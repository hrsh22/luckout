/**
 * The Solana program, as the server uses it (ADR-0015). `Chain` is the transport (RPC here, LiteSVM in tests);
 * `Solana` holds our three keys and sends: every transaction is signed, saved by the caller, then sent, so one
 * interrupted by a crash is resumed rather than signed twice.
 *
 * Keys: the operator admits and settles; the fee payer pays every fee and rent and has no rights in the program;
 * the Pay Wallet pays Bitrefill. None is the owner, which lives in the owner's own wallet.
 */
import {
  type AddressLookupTableAccount,
  ComputeBudgetProgram,
  Connection,
  Keypair,
  type ParsedInstruction,
  type PartiallyDecodedInstruction,
  PublicKey,
  SendTransactionError,
  type TokenBalance,
  Transaction,
  type TransactionInstruction,
  TransactionMessage,
  VersionedTransaction
} from "@solana/web3.js"
import { Clock, Config, Context, Data, type Duration, Effect, Layer, Option, Redacted, Schedule } from "effect"
import { createHmac, createPublicKey, randomBytes, timingSafeEqual, verify } from "node:crypto"
import {
  base58,
  type Checkout,
  type Config as ProgramConfig,
  type Customer,
  decodeAccount,
  decodeEvents,
  IDL_PROGRAM_ID,
  type Program,
  type ProgramEvent,
  programAt,
  programError,
  type Randomness,
  type VrfAnswer,
  vrfAnswerOf
} from "./Program.ts"

/** The program refused the transaction; nothing changed onchain. `name` is its error's name, when it's one of ours. */
export class ProgramRejected
  extends Data.TaggedError("ProgramRejected")<{ readonly message: string; readonly name?: string }>
{}
/** RPC or network trouble: the outcome is unknown. */
export class SolanaUnavailable extends Data.TaggedError("SolanaUnavailable")<{ readonly message: string }> {}
/** A signed transaction that never landed and no longer can (its blockhash expired); sign a new one. */
export class TxExpired extends Data.TaggedError("TxExpired")<{ readonly signature: string }> {}
/** The chain refused a transaction before running it for good (preflight, or LiteSVM): it never landed. */
export class Refused
  extends Data.TaggedError("Refused")<{ readonly error: TxError; readonly logs: ReadonlyArray<string> }>
{}

/** A transaction to co-sign that isn't one we prepared, or isn't signed by its customer: the fee payer never signs it. */
export class NotOurs extends Data.TaggedError("NotOurs")<{ readonly message: string }> {}

/** Why a transaction failed: the program's custom error code if it has one, and a readable form. */
export interface TxError {
  readonly code?: number
  readonly text: string
}

export interface RawAccount {
  readonly owner: PublicKey
  readonly lamports: bigint
  readonly data: Buffer
}

/** A transaction that ran (or was simulated). */
export interface Ran {
  readonly error: TxError | undefined
  readonly logs: ReadonlyArray<string>
  /** Data of the inner instructions our program called itself with: `emit_cpi!` events. */
  readonly inner: ReadonlyArray<Uint8Array>
  /** Its own instructions, as sent (only those the RPC leaves undecoded): MagicBlock's answer is one (ADR-0017). */
  readonly outer?: ReadonlyArray<
    { readonly program: PublicKey; readonly accounts: ReadonlyArray<PublicKey>; readonly data: Uint8Array }
  >
  readonly returnData: Buffer | undefined
  readonly units: number | undefined
  /** When it landed (Unix seconds), if the chain dates it. */
  readonly time?: number | undefined
  /** Who signed it. */
  readonly signers?: ReadonlyArray<PublicKey>
  /** The token balances it changed: each token account, its owner and mint, and by how much (base units). */
  readonly tokens?: ReadonlyArray<TokenChange>
}

export interface TokenChange {
  readonly account: PublicKey
  readonly owner: PublicKey | undefined
  readonly mint: PublicKey
  readonly change: bigint
}

/** A signed transaction, saved before it is sent. */
export interface Signed {
  readonly signature: string
  /** base64 of the signed transaction */
  readonly bytes: string
  readonly lastValidBlockHeight: number
}

/** A simulation, with the watched accounts as it leaves them (undefined where one doesn't exist). */
export interface Simulated extends Ran {
  readonly accounts: Array<RawAccount | undefined>
}

export interface Outcome {
  readonly signature: string
  readonly events: ReadonlyArray<ProgramEvent>
  readonly returnData: Buffer | undefined
  readonly units: number | undefined
}

export class Chain extends Context.Service<Chain, {
  accounts(keys: ReadonlyArray<PublicKey>): Effect.Effect<Array<RawAccount | undefined>, SolanaUnavailable>
  readonly blockhash: Effect.Effect<
    { readonly blockhash: string; readonly lastValidBlockHeight: number },
    SolanaUnavailable
  >
  readonly blockHeight: Effect.Effect<number, SolanaUnavailable>
  /** Sends signed bytes. Already-landed bytes are fine to send again: the chain runs a signature once. */
  submit(bytes: Uint8Array): Effect.Effect<void, SolanaUnavailable | Refused>
  /** What a landed transaction did; undefined while the chain hasn't got it. */
  landed(signature: string): Effect.Effect<Ran | undefined, SolanaUnavailable>
  /** How long to wait between looks at a sent transaction: 500 ms unless given. LiteSVM lands it as it's sent. */
  readonly lookEvery?: Duration.Input
  /** Runs bytes without landing them (signatures unchecked, on the newest blockhash); `watch`: accounts to read back as it leaves them. */
  simulate(bytes: Uint8Array, watch?: ReadonlyArray<PublicKey>): Effect.Effect<Simulated, SolanaUnavailable>
  balance(key: PublicKey): Effect.Effect<bigint, SolanaUnavailable>
  /** `key`'s newest transactions first, at most `limit`, and only those after `until` when it's given. */
  signatures(key: PublicKey, limit: number, until?: string): Effect.Effect<Array<string>, SolanaUnavailable>
}>()("luckout/Chain") {
  /** RPC: SOLANA_RPC_URL, or the cluster's public endpoint. */
  static readonly layer = Layer.effect(
    Chain,
    Effect.gen(function*() {
      const cluster = yield* Cluster
      const url = yield* Config.String("SOLANA_RPC_URL").pipe(
        Config.withDefault(
          cluster === "mainnet"
            ? "https://api.mainnet-beta.solana.com"
            : cluster === "devnet"
            ? "https://api.devnet.solana.com"
            : "http://127.0.0.1:8899"
        )
      )
      const conn = new Connection(url, "confirmed")
      const txError = (err: unknown): TxError => {
        const custom = (err as { InstructionError?: [number, { Custom?: number }] })?.InstructionError?.[1]?.Custom
        return { ...(typeof custom === "number" ? { code: custom } : {}), text: JSON.stringify(err) }
      }
      const ours = (ix: ParsedInstruction | PartiallyDecodedInstruction): ix is PartiallyDecodedInstruction =>
        "data" in ix && ix.programId.equals(program.id)
      const program = programAt(yield* ProgramId)

      return Chain.of({
        accounts: (keys) =>
          Effect.forEach(
            Array.from({ length: Math.ceil(keys.length / 100) }, (_, i) => keys.slice(i * 100, i * 100 + 100)),
            (chunk) => rpc("accounts", () => conn.getMultipleAccountsInfo([...chunk])),
            { concurrency: 4 }
          ).pipe(
            Effect.map((pages) =>
              pages.flat().map((a) =>
                a ? { owner: a.owner, lamports: BigInt(a.lamports), data: Buffer.from(a.data) } : undefined
              )
            )
          ),
        // The *AndContext calls: the plain ones wrap a failure in a new Error and drop its cause.
        blockhash: rpc("blockhash", () => conn.getLatestBlockhashAndContext("confirmed").then((r) => r.value)),
        blockHeight: rpc("block height", () => conn.getBlockHeight("confirmed")),
        submit: (bytes) =>
          Effect.tryPromise({
            try: () => conn.sendRawTransaction(bytes, { preflightCommitment: "confirmed", maxRetries: 5 }),
            catch: (e) => e
          }).pipe(Effect.matchEffect({ onSuccess: () => Effect.void, onFailure: submitFailure })),
        landed: (signature) =>
          rpc(
            "transaction",
            () => conn.getParsedTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 })
          ).pipe(
            Effect.map((tx) =>
              tx
                ? {
                  error: tx.meta?.err ? txError(tx.meta.err) : undefined,
                  logs: tx.meta?.logMessages ?? [],
                  inner: (tx.meta?.innerInstructions ?? []).flatMap((g) =>
                    g.instructions.filter(ours).map((ix) => base58.decode(ix.data))
                  ),
                  outer: tx.transaction.message.instructions.flatMap((ix) =>
                    "data" in ix ? [{ program: ix.programId, accounts: ix.accounts, data: base58.decode(ix.data) }] : []
                  ),
                  returnData: undefined,
                  units: tx.meta?.computeUnitsConsumed,
                  time: tx.blockTime ?? undefined,
                  signers: tx.transaction.message.accountKeys.filter((k) => k.signer).map((k) => k.pubkey),
                  tokens: tokenChanges(
                    tx.transaction.message.accountKeys.map((k) => k.pubkey),
                    tx.meta?.preTokenBalances ?? [],
                    tx.meta?.postTokenBalances ?? []
                  )
                }
                : undefined
            )
          ),
        simulate: (bytes, watch = []) =>
          rpc("simulate", () =>
            conn.simulateTransaction(VersionedTransaction.deserialize(bytes), {
              sigVerify: false,
              // Its own newest blockhash: what a quote simulates was built without one (Solana.simulate).
              replaceRecentBlockhash: true,
              commitment: "confirmed",
              ...(watch.length > 0
                ? { accounts: { encoding: "base64" as const, addresses: watch.map((k) => k.toBase58()) } }
                : {})
            })).pipe(
              Effect.map(({ value }) => ({
                error: value.err ? txError(value.err) : undefined,
                logs: value.logs ?? [],
                inner: [],
                returnData: value.returnData ? Buffer.from(value.returnData.data[0], "base64") : undefined,
                units: value.unitsConsumed,
                accounts: watch.map((_, i) => {
                  const a = value.accounts?.[i]
                  return a
                    ? {
                      owner: new PublicKey(a.owner),
                      lamports: BigInt(a.lamports),
                      data: Buffer.from(a.data[0] ?? "", "base64")
                    }
                    : undefined
                })
              }))
            ),
        balance: (key) =>
          rpc("balance", () => conn.getBalanceAndContext(key, "confirmed").then((r) => r.value)).pipe(
            Effect.map(BigInt)
          ),
        signatures: (key, limit, until) =>
          rpc(
            "signatures",
            () => conn.getSignaturesForAddress(key, { limit, ...(until ? { until } : {}) }, "confirmed")
          ).pipe(
            Effect.map((s) => s.map((x) => x.signature))
          )
      })
    })
  )
}

/** The oldest Config `recentConfig` gives; past it (the RPC hasn't answered the background reads), it reads live. */
const RECENT_CONFIG_MS = 60_000
/** A blockhash for a transaction only simulated: the RPC puts its own newest in (`replaceRecentBlockhash`). */
const ANY_BLOCKHASH = PublicKey.default.toBase58()

/** Each try of an RPC read gets this long. */
const RPC_TRY = "8 seconds"

/**
 * Why an RPC call failed, without the RPC's address (it can hold a key): the error, and its cause's code. Node's fetch
 * says only "fetch failed"; the cause says why (a connect timeout, a reset, an unreachable network).
 */
export const rpcFailure = (e: unknown): string => {
  const cause = (e as { cause?: { code?: unknown; name?: unknown; errors?: ReadonlyArray<{ code?: unknown }> } } | null)
    ?.cause
  // Codes only: a cause's message can name the host.
  const codes = cause
    ? [cause.code, ...(cause.errors ?? []).map((x) => x.code)].filter((c) => typeof c === "string")
    : []
  const detail = codes.length > 0
    ? [...new Set(codes)].join(", ")
    : typeof cause?.name === "string"
    ? cause.name
    : undefined
  return detail ? `${e} (${detail})` : String(e)
}

/** Worth asking again: the network failed (fetch threw, with a cause), the try timed out, or the RPC failed itself (HTTP 5xx). */
const transient = (e: unknown) =>
  e === TIMED_OUT || (e instanceof TypeError && e.cause !== undefined) ||
  /^5\d\d /.test(e instanceof Error ? e.message : "")
const TIMED_OUT = Symbol("timed out")

/**
 * An RPC read: tried up to 3 times, a quarter and a half second apart, while it fails in a way that may pass (above);
 * 25 seconds at most in all. A JSON-RPC error (the request itself is wrong) or a rate limit (web3.js retries those) isn't
 * tried again. Only reads go through here: a send isn't idempotent until it's signed, and has its own path (`submit`).
 */
export const rpc = <A>(what: string, f: () => Promise<A>): Effect.Effect<A, SolanaUnavailable> =>
  Effect.tryPromise({ try: f, catch: (e) => e }).pipe(
    Effect.timeoutOrElse({ duration: RPC_TRY, orElse: () => Effect.fail(TIMED_OUT) }),
    Effect.retry({ times: 2, schedule: Schedule.exponential("250 millis"), while: transient }),
    Effect.mapError((e) =>
      new SolanaUnavailable({ message: `${what}: ${e === TIMED_OUT ? "timed out" : rpcFailure(e)}` })
    )
  )

/** What a parsed transaction did to token balances, from its balances before and after (`keys`: its accounts, in order). */
const tokenChanges = (
  keys: ReadonlyArray<PublicKey>,
  pre: ReadonlyArray<TokenBalance>,
  post: ReadonlyArray<TokenBalance>
): Array<TokenChange> => {
  const changes = new Map<number, { mint: string; owner: string | undefined; change: bigint }>()
  for (const [list, sign] of [[pre, -1n], [post, 1n]] as const) {
    for (const b of list) {
      const was = changes.get(b.accountIndex)
      changes.set(b.accountIndex, {
        mint: b.mint,
        owner: b.owner ?? was?.owner,
        change: (was?.change ?? 0n) + sign * BigInt(b.uiTokenAmount.amount)
      })
    }
  }
  return [...changes].flatMap(([i, c]) =>
    keys[i] && c.change !== 0n
      ? [{
        account: keys[i],
        owner: c.owner ? new PublicKey(c.owner) : undefined,
        mint: new PublicKey(c.mint),
        change: c.change
      }]
      : []
  )
}

/** A send RPC's error: a resend of landed bytes is fine, a preflight refusal is `Refused`, the rest is trouble. */
const submitFailure = (e: unknown): Effect.Effect<void, SolanaUnavailable | Refused> => {
  const text = String(e)
  if (/already been processed|AlreadyProcessed/i.test(text)) return Effect.void
  if (e instanceof SendTransactionError) {
    const logs = e.logs ?? []
    const custom = /custom program error: 0x([0-9a-f]+)/i.exec(text)
    if (logs.length > 0 || custom) {
      return Effect.fail(new Refused({ error: { ...(custom ? { code: parseInt(custom[1]!, 16) } : {}), text }, logs }))
    }
  }
  return Effect.fail(new SolanaUnavailable({ message: `send: ${text}` }))
}

/** localnet, devnet or mainnet. Anything else refuses to start, so a typo can't switch off the non-mainnet guards. */
export const Cluster = Config.Literals(["localnet", "devnet", "mainnet"], "SOLANA_CLUSTER").pipe(
  Config.withDefault("devnet")
)

/** This deployment's program: staging and production each have their own (ADR-0015, "Environments"). */
export const ProgramId = Config.String("SOLANA_PROGRAM_ID").pipe(
  Config.withDefault(IDL_PROGRAM_ID.toBase58()),
  Config.map((s) => new PublicKey(s))
)

/** A key from a base58 secret (64 bytes, as Phantom and `solana-keygen` export them). */
const keypair = (name: string) =>
  Config.option(Config.Redacted(name)).pipe(
    Config.map(Option.map((secret) => Keypair.fromSecretKey(base58.decode(Redacted.value(secret)))))
  )

/** Each transaction asks for this much compute, and pays this priority fee per unit (micro-lamports). */
const UNITS = 400_000
const DEFAULT_PRIORITY = 10_000
/**
 * Transactions a customer signs that we pay for, per account per UTC day (SOLANA_DAILY_COSIGNS): far above any
 * customer's real use, so our fee payer's SOL goes only so far for any one account.
 */
const DEFAULT_DAILY_COSIGNS = 50

export type SignerName = "operator" | "payWallet"

/**
 * A signature from a key we don't hold, on a transaction we built and signed: the verifier's (ADR-0018). Given the
 * transaction (base64, with our signatures), it answers with its key and its signature of the message.
 */
export type Cosigner<E> = (
  transaction: string
) => Effect.Effect<{ readonly key: PublicKey; readonly signature: Uint8Array }, E>

/** How a prepared transaction is built: its compute limit, and lookup tables, which make it a v0 transaction. */
export interface PrepareOptions {
  readonly units?: number
  readonly lookupTables?: ReadonlyArray<AddressLookupTableAccount>
  /** Who pays its fee instead of our fee payer: the owner, whose wallet signs and pays alone, then `relay` sends it. */
  readonly payer?: PublicKey
}

/** Whether `signature` is `key`'s Ed25519 signature of `message`. */
export const signedBy = (key: PublicKey, message: Uint8Array, signature: Uint8Array) =>
  verify(
    null,
    message,
    createPublicKey({
      key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), key.toBuffer()]),
      format: "der",
      type: "spki"
    }),
    signature
  )

const rejected = (error: TxError, logs: ReadonlyArray<string>) => {
  const ours = error.code === undefined ? undefined : programError(error.code)
  const anchor = logs.map((l) => /Error Message: (.+?)\.?$/.exec(l)?.[1]).find(Boolean)
  return new ProgramRejected({ message: ours?.msg ?? anchor ?? error.text, ...(ours ? { name: ours.name } : {}) })
}

export class Solana extends Context.Service<Solana, {
  readonly cluster: "localnet" | "devnet" | "mainnet"
  readonly program: Program
  readonly operator: PublicKey | undefined
  readonly feePayer: PublicKey | undefined
  /** The Pay Wallet's own address (its USDC account is `Config.pay_wallet`). */
  readonly payWallet: PublicKey | undefined
  account(key: PublicKey): Effect.Effect<RawAccount | undefined, SolanaUnavailable>
  accounts(keys: ReadonlyArray<PublicKey>): Effect.Effect<Array<RawAccount | undefined>, SolanaUnavailable>
  readonly config: Effect.Effect<ProgramConfig, SolanaUnavailable>
  /**
   * Config as read in the background every 15 seconds (a live read when that's over a minute old): for what may show a
   * moment-old value, the program's public state, the shop's pause and the USDC mint. Admissions, settles and quotes
   * read `config`.
   */
  readonly recentConfig: Effect.Effect<ProgramConfig, SolanaUnavailable>
  /** The verifier's key while the owner has named one (ADR-0018): it co-signs every `settle` that confirms a card and every `advance`. */
  readonly verifier: Effect.Effect<PublicKey | undefined, SolanaUnavailable>
  customer(wallet: PublicKey): Effect.Effect<Customer | undefined, SolanaUnavailable>
  checkout(address: PublicKey): Effect.Effect<Checkout | undefined, SolanaUnavailable>
  /** A round's Randomness account (ADR-0017), while it's open. */
  randomness(address: PublicKey): Effect.Effect<Randomness | undefined, SolanaUnavailable>
  /**
   * MagicBlock's transaction that answered `input`, the request stored at a Randomness account: among the newest 10 that
   * touched it, the one whose call to MagicBlock's program for that input landed. It carries the output and proof.
   */
  vrfAnswer(
    randomness: PublicKey,
    input: Uint8Array
  ): Effect.Effect<{ readonly signature: string; readonly answer: VrfAnswer } | undefined, SolanaUnavailable>
  /** Runs instructions without sending them, paid by the fee payer: quotes. */
  simulate(ixs: ReadonlyArray<TransactionInstruction>): Effect.Effect<Outcome, ProgramRejected | SolanaUnavailable>
  /**
   * Signs with the fee payer and `signers` (and `cosign`, the verifier, last), lets `persist` save it, sends it and waits
   * until it lands.
   */
  send<E, C = never>(
    ixs: ReadonlyArray<TransactionInstruction>,
    signers: ReadonlyArray<SignerName>,
    persist: (signed: Signed) => Effect.Effect<void, E>,
    cosign?: Cosigner<C>
  ): Effect.Effect<Outcome, ProgramRejected | SolanaUnavailable | E | C>
  /** The outcome of a transaction signed earlier, sending its bytes again while its blockhash is still valid. */
  resume(signed: Signed): Effect.Effect<Outcome, ProgramRejected | SolanaUnavailable | TxExpired>
  balance(key: PublicKey): Effect.Effect<bigint, SolanaUnavailable>
  signatures(key: PublicKey, limit: number, until?: string): Effect.Effect<Array<string>, SolanaUnavailable>
  /** What any landed transaction did, ours or not; undefined while the chain hasn't got it. */
  landed(signature: string): Effect.Effect<Ran | undefined, SolanaUnavailable>
  /** A landed transaction's events, if it succeeded. */
  transaction(signature: string): Effect.Effect<Outcome | undefined, SolanaUnavailable>
  /**
   * A transaction a customer signs and we pay for (ADR-0015): built here with our fee payer, handed out unsigned with a
   * token that binds its exact bytes. Only `cosign` adds the fee payer's signature, and only to those bytes.
   */
  prepare(
    ixs: ReadonlyArray<TransactionInstruction>,
    signer: PublicKey,
    options?: PrepareOptions
  ): Effect.Effect<{ readonly transaction: string; readonly token: string }, SolanaUnavailable>
  /** Simulates a prepared transaction as it stands, unsigned, and reads back `watch` as it leaves them. */
  inspect(transaction: string, watch: ReadonlyArray<PublicKey>): Effect.Effect<Simulated, SolanaUnavailable>
  /**
   * Checks a prepared transaction came back unchanged and signed by its customer, `account` (the signed-in one), within
   * the co-signs a day we pay for an account (SOLANA_DAILY_COSIGNS), then signs as fee payer, sends and waits.
   */
  cosign(
    transaction: string,
    token: string,
    account: string
  ): Effect.Effect<Outcome, ProgramRejected | SolanaUnavailable | NotOurs>
  /** Each account's co-signs so far today (UTC), as `cosign` counts them. */
  readonly cosignsToday: Effect.Effect<ReadonlyArray<readonly [account: string, count: number]>>
  /**
   * Sends a transaction its signers paid for themselves, as they signed it, and waits: the owner's (prepared with
   * `payer`). We sign nothing, so a wallet that adds its own instructions before signing (Phantom's Lighthouse checks)
   * changes nothing of ours.
   */
  relay(transaction: string): Effect.Effect<Outcome, ProgramRejected | SolanaUnavailable | NotOurs>
}>()("luckout/Solana") {
  static readonly layer = Layer.effect(
    Solana,
    Effect.gen(function*() {
      const chain = yield* Chain
      const cluster = yield* Cluster
      const program = programAt(yield* ProgramId)
      const operator = Option.getOrUndefined(yield* keypair("SOLANA_OPERATOR_SECRET_KEY"))
      const feePayer = Option.getOrUndefined(yield* keypair("SOLANA_FEE_PAYER_SECRET_KEY"))
      const payWallet = Option.getOrUndefined(yield* keypair("SOLANA_PAY_WALLET_SECRET_KEY"))
      const priority = yield* Config.Int("SOLANA_PRIORITY_MICROLAMPORTS").pipe(Config.withDefault(DEFAULT_PRIORITY))
      const dailyCosigns = yield* Config.Int("SOLANA_DAILY_COSIGNS").pipe(Config.withDefault(DEFAULT_DAILY_COSIGNS))
      // Binds a prepared transaction's bytes. Its blockhash expires in about a minute, so a restart's new secret costs nothing.
      const prepareSecret = randomBytes(32)
      const bind = (message: Buffer) => createHmac("sha256", prepareSecret).update(message).digest("base64url")

      const account = (key: PublicKey) => chain.accounts([key]).pipe(Effect.map((a) => a[0]))
      const decoded = <T>(name: "Config" | "Customer" | "Checkout" | "Randomness" | "Verifier", key: PublicKey) =>
        account(key).pipe(
          Effect.map((a) =>
            a && a.owner.equals(program.id) && a.data.length > 0 ? decodeAccount<T>(name, a.data) : undefined
          )
        )

      const config = decoded<ProgramConfig>("Config", program.config).pipe(
        Effect.flatMap((c) =>
          c
            ? Effect.succeed(c)
            : Effect.fail(
              new SolanaUnavailable({ message: `the program at ${program.id.toBase58()} isn't initialized` })
            )
        )
      )

      let kept: { readonly config: ProgramConfig; readonly at: number } | undefined
      const keep = Effect.tap(
        config,
        (c) => Effect.map(Clock.currentTimeMillis, (at) => void (kept = { config: c, at }))
      )
      const recentConfig = Effect.flatMap(
        Clock.currentTimeMillis,
        (now) => kept && now - kept.at < RECENT_CONFIG_MS ? Effect.succeed(kept.config) : keep
      )
      // ponytail: one RPC read every 15 s whatever the traffic (about 5,800 a day). It also keeps a connection to the RPC
      // open (web3.js drops one idle for 19 s), so a quiet server's next read doesn't wait on a new TCP and TLS handshake.
      yield* keep.pipe(Effect.ignore, Effect.repeat(Schedule.spaced("15 seconds")), Effect.forkScoped)

      const need = <A>(key: A | undefined, name: string) =>
        key ? Effect.succeed(key) : Effect.fail(new SolanaUnavailable({ message: `${name} isn't set` }))

      const build = (
        ixs: ReadonlyArray<TransactionInstruction>,
        signers: ReadonlyArray<Keypair>,
        recent = chain.blockhash
      ) =>
        Effect.gen(function*() {
          const payer = yield* need(feePayer, "SOLANA_FEE_PAYER_SECRET_KEY")
          const { blockhash, lastValidBlockHeight } = yield* recent
          const tx = new Transaction({ feePayer: payer.publicKey, blockhash, lastValidBlockHeight }).add(
            ComputeBudgetProgram.setComputeUnitLimit({ units: UNITS }),
            ComputeBudgetProgram.setComputeUnitPrice({ microLamports: priority }),
            ...ixs
          )
          tx.sign(payer, ...signers.filter((s) => !s.publicKey.equals(payer.publicKey)))
          return { tx, lastValidBlockHeight }
        })

      const outcome = (signature: string, ran: Ran) =>
        ran.error
          ? Effect.fail(rejected(ran.error, ran.logs))
          : Effect.succeed({
            signature,
            events: decodeEvents(ran.logs, ran.inner),
            returnData: ran.returnData,
            units: ran.units
          })

      /** Waits for `signed` to land, sending it again now and then, until its blockhash has expired. */
      const deliver = (signed: Signed): Effect.Effect<Outcome, ProgramRejected | SolanaUnavailable | TxExpired> =>
        Effect.gen(function*() {
          const bytes = Buffer.from(signed.bytes, "base64")
          for (let tries = 0;; tries++) {
            const ran = yield* chain.landed(signed.signature)
            if (ran) return yield* outcome(signed.signature, ran)
            if ((yield* chain.blockHeight) > signed.lastValidBlockHeight) {
              // A lagging node may not have shown it yet: ask once more before calling it expired.
              const late = yield* chain.landed(signed.signature)
              if (late) return yield* outcome(signed.signature, late)
              return yield* new TxExpired({ signature: signed.signature })
            }
            if (tries % 4 === 0) {
              yield* chain.submit(bytes).pipe(Effect.catchTag("Refused", (r) => Effect.fail(rejected(r.error, r.logs))))
            }
            yield* Effect.sleep(chain.lookEvery ?? "500 millis")
          }
        })

      const send: Solana["Service"]["send"] = (ixs, signers, persist, cosign) =>
        Effect.gen(function*() {
          const keys = yield* Effect.forEach(signers, (s) =>
            s === "operator"
              ? need(operator, "SOLANA_OPERATOR_SECRET_KEY")
              : need(payWallet, "SOLANA_PAY_WALLET_SECRET_KEY"))
          const { tx, lastValidBlockHeight } = yield* build(ixs, keys)
          if (cosign) {
            const { key, signature } = yield* cosign(
              tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64")
            )
            tx.addSignature(key, Buffer.from(signature))
          }
          // Every signature must be there and check, the cosigner's too.
          const bytes = yield* Effect.try({
            try: () => tx.serialize().toString("base64"),
            catch: (e) => new SolanaUnavailable({ message: `not fully signed: ${e}` })
          })
          const signed = { signature: base58.encode(tx.signature!), bytes, lastValidBlockHeight }
          yield* persist(signed)
          return yield* deliver(signed).pipe(
            // Freshly signed, it can't have expired before its first send: only an hour-long outage gets here.
            Effect.catchTag(
              "TxExpired",
              (e) => Effect.fail(new SolanaUnavailable({ message: `expired before landing: ${e.signature}` }))
            )
          )
        })

      const prepare: Solana["Service"]["prepare"] = (ixs, signer, options = {}) =>
        Effect.gen(function*() {
          const payer = options.payer
            ? { publicKey: options.payer }
            : yield* need(feePayer, "SOLANA_FEE_PAYER_SECRET_KEY")
          if (!ixs.some((ix) => ix.keys.some((k) => k.isSigner && k.pubkey.equals(signer)))) {
            return yield* new SolanaUnavailable({ message: "the customer signs nothing in this transaction" })
          }
          const { blockhash, lastValidBlockHeight } = yield* chain.blockhash
          const all = [
            ComputeBudgetProgram.setComputeUnitLimit({ units: options.units ?? UNITS }),
            ComputeBudgetProgram.setComputeUnitPrice({ microLamports: priority }),
            ...ixs
          ]
          if (options.lookupTables) {
            const tables = options.lookupTables
            return yield* Effect.try({
              try: () => {
                const message = new TransactionMessage({
                  payerKey: payer.publicKey,
                  recentBlockhash: blockhash,
                  instructions: all
                }).compileToV0Message([...tables])
                return {
                  transaction: Buffer.from(new VersionedTransaction(message).serialize()).toString("base64"),
                  token: bind(Buffer.from(message.serialize()))
                }
              },
              catch: (e) => new SolanaUnavailable({ message: `the transaction is too big: ${e}` })
            })
          }
          const tx = new Transaction({ feePayer: payer.publicKey, blockhash, lastValidBlockHeight }).add(...all)
          return {
            transaction: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"),
            token: bind(tx.serializeMessage())
          }
        })

      // ponytail: in memory, one process (ADR-0006), per UTC day, so a restart counts the day afresh; count in the
      // database over the last 24 hours if that ever matters.
      let today = 0
      const cosigned = new Map<string, number>()
      /** Counts one of `account`'s co-signs today; false once it has had its day's. */
      const spendCosign = (account: string) => {
        const day = Math.floor(Date.now() / 86_400_000)
        if (day !== today) {
          today = day
          cosigned.clear()
        }
        const n = cosigned.get(account) ?? 0
        if (n >= dailyCosigns) return false
        cosigned.set(account, n + 1)
        return true
      }
      const cosignsToday = Effect.sync(() => today === Math.floor(Date.now() / 86_400_000) ? [...cosigned] : [])

      // Legacy and v0 alike: the message's bytes are what the token binds and what every signature signs.
      const cosign: Solana["Service"]["cosign"] = (transaction, token, account) =>
        Effect.gen(function*() {
          const payer = yield* need(feePayer, "SOLANA_FEE_PAYER_SECRET_KEY")
          const tx = yield* Effect.try({
            try: () => VersionedTransaction.deserialize(Buffer.from(transaction, "base64")),
            catch: () => new NotOurs({ message: "That isn't a transaction" })
          })
          const message = Buffer.from(tx.message.serialize())
          const expected = Buffer.from(bind(message))
          const given = Buffer.from(token)
          if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
            return yield* new NotOurs({ message: "That transaction isn't the one we prepared" })
          }
          // Every signature but ours must be there and valid: we pay only for what its customer signed.
          const signers = tx.message.staticAccountKeys.slice(0, tx.message.header.numRequiredSignatures)
          const others = signers.flatMap((key, i) =>
            key.equals(payer.publicKey) ? [] : [{ key, signature: tx.signatures[i]! }]
          )
          if (others.length === 0 || others.some((s) => !signedBy(s.key, message, s.signature))) {
            return yield* new NotOurs({ message: "That transaction isn't signed by its customer" })
          }
          // Each account's own transactions count against its own day, whoever sends them.
          if (!others.some((s) => s.key.toBase58() === account)) {
            return yield* new NotOurs({ message: "That transaction isn't yours" })
          }
          if (!spendCosign(account)) {
            return yield* new NotOurs({
              message:
                `That's ${dailyCosigns} transactions today, the most Luckout pays for in a day. Try again tomorrow (UTC).`
            })
          }
          tx.sign([payer])
          const lastValidBlockHeight = (yield* chain.blockHeight) + 150
          return yield* deliver({
            signature: base58.encode(tx.signatures[0]!),
            bytes: Buffer.from(tx.serialize()).toString("base64"),
            lastValidBlockHeight
          }).pipe(
            Effect.catchTag(
              "TxExpired",
              () => Effect.fail(new SolanaUnavailable({ message: "it expired before it landed; prepare it again" }))
            )
          )
        })

      const relay: Solana["Service"]["relay"] = (transaction) =>
        Effect.gen(function*() {
          const tx = yield* Effect.try({
            try: () => VersionedTransaction.deserialize(Buffer.from(transaction, "base64")),
            catch: () => new NotOurs({ message: "That isn't a transaction" })
          })
          const message = tx.message.serialize()
          const signers = tx.message.staticAccountKeys.slice(0, tx.message.header.numRequiredSignatures)
          if (feePayer && signers.some((k) => k.equals(feePayer.publicKey))) {
            return yield* new NotOurs({ message: "Our fee payer signs only through cosign" })
          }
          if (signers.some((key, i) => !signedBy(key, message, tx.signatures[i]!))) {
            return yield* new NotOurs({ message: "That transaction isn't fully signed" })
          }
          const lastValidBlockHeight = (yield* chain.blockHeight) + 150
          return yield* deliver({
            signature: base58.encode(tx.signatures[0]!),
            bytes: transaction,
            lastValidBlockHeight
          }).pipe(
            Effect.catchTag(
              "TxExpired",
              () => Effect.fail(new SolanaUnavailable({ message: "it expired before it landed; prepare it again" }))
            )
          )
        })

      return Solana.of({
        cluster,
        program,
        operator: operator?.publicKey,
        feePayer: feePayer?.publicKey,
        payWallet: payWallet?.publicKey,
        account,
        accounts: chain.accounts,
        config,
        recentConfig,
        verifier: Effect.flatMap(config, (c) =>
          c.verifier_set
            ? decoded<{ readonly key: PublicKey }>("Verifier", program.verifier).pipe(Effect.map((v) => v?.key))
            : Effect.succeed(undefined)),
        customer: (wallet) => decoded<Customer>("Customer", program.customer(wallet)),
        checkout: (address) => decoded<Checkout>("Checkout", address),
        randomness: (address) => decoded<Randomness>("Randomness", address),
        vrfAnswer: (randomness, input) =>
          Effect.gen(function*() {
            for (const signature of yield* chain.signatures(randomness, 10)) {
              const ran = yield* chain.landed(signature)
              const answer = ran && !ran.error
                ? ran.outer?.map(vrfAnswerOf).find((a) => a?.input.equals(input))
                : undefined
              if (answer) return { signature, answer }
            }
            return undefined
          }),
        simulate: (ixs) =>
          Effect.gen(function*() {
            // The RPC simulates on its own newest blockhash (Chain.simulate), so a quote waits on no blockhash read first.
            const { tx } = yield* build(ixs, [], Effect.succeed({ blockhash: ANY_BLOCKHASH, lastValidBlockHeight: 0 }))
            const ran = yield* chain.simulate(tx.serialize())
            return yield* outcome("simulation", ran)
          }),
        send,
        relay,
        resume: deliver,
        balance: chain.balance,
        signatures: chain.signatures,
        landed: chain.landed,
        transaction: (signature) =>
          chain.landed(signature).pipe(
            Effect.map((ran) =>
              ran && !ran.error
                ? { signature, events: decodeEvents(ran.logs, ran.inner), returnData: ran.returnData, units: ran.units }
                : undefined
            )
          ),
        prepare,
        inspect: (transaction, watch) => chain.simulate(Buffer.from(transaction, "base64"), watch),
        cosign,
        cosignsToday
      })
    })
  )
}

/**
 * Refuses to start a server whose keys aren't the program's: the operator must be Config's, and the Pay Wallet must own
 * Config's Pay Wallet account. Otherwise every admission, settlement or payment would fail, one checkout at a time. A
 * chain that can't be asked stops the start too, as an unreachable database does; pm2 starts it again.
 */
export const checkKeys = Effect.gen(function*() {
  const solana = yield* Solana
  const config = yield* solana.config.pipe(
    Effect.catch((e) => Effect.die(`couldn't read the program's Config (${e.message})`))
  )
  const verifier = yield* solana.verifier.pipe(Effect.orDie)
  // The owner's key never goes on the server (ADR-0015): a server that was broken into would hold every owner power. Nor
  // does the verifier's (ADR-0018), which checks what the server asks.
  for (
    const [name, key] of [
      ["SOLANA_FEE_PAYER_SECRET_KEY", solana.feePayer],
      ["SOLANA_OPERATOR_SECRET_KEY", solana.operator],
      ["SOLANA_PAY_WALLET_SECRET_KEY", solana.payWallet]
    ] as const
  ) {
    if (key && (config.owner.equals(key) || config.pending_owner?.equals(key))) {
      return yield* Effect.die(
        `${name} is the program's ${
          config.owner.equals(key) ? "owner" : "proposed owner"
        }. The owner's key stays in the owner's wallet, never on the server.`
      )
    }
    if (key && verifier?.equals(key)) {
      return yield* Effect.die(
        `${name} is the program's verifier. Its key stays with the verifier, never on the server.`
      )
    }
  }
  if (solana.operator && !config.operator.equals(solana.operator)) {
    return yield* Effect.die(
      `SOLANA_OPERATOR_SECRET_KEY is ${solana.operator.toBase58()}, but the program's operator is ${config.operator.toBase58()}`
    )
  }
  const pay = yield* solana.account(config.pay_wallet).pipe(Effect.orDie)
  if (solana.payWallet && pay && !new PublicKey(pay.data.subarray(32, 64)).equals(solana.payWallet)) {
    return yield* Effect.die(
      `SOLANA_PAY_WALLET_SECRET_KEY doesn't own the program's Pay Wallet account ${config.pay_wallet.toBase58()}`
    )
  }
})
