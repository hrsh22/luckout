import { BitrefillUnavailable } from "@luckout/api"
import { address, getTransactionDecoder, lamports as kitLamports } from "@solana/kit"
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
  VersionedTransaction
} from "@solana/web3.js"
import { createTransferCheckedInstruction } from "@solana/spl-token"
import { ConfigProvider, Effect, Layer } from "effect"
import { SqlClient } from "effect/sql"
import { FailedTransactionMetadata, LiteSVM, type TransactionMetadata } from "litesvm"
import { createHash, randomBytes } from "node:crypto"
import { readFileSync } from "node:fs"
import { Alerts, plain } from "./Alerts.ts"
import { Bitrefill } from "./Bitrefill.ts"
import { type Client, GuestClient, PriceClient } from "./GuestClient.ts"
import { Lookups } from "./Lookups.ts"
import { OrderLogins } from "./OrderLogins.ts"
import {
  base58,
  IDL_PROGRAM_ID,
  type Mode,
  type Program,
  programAt,
  VRF_ORACLE,
  VRF_PROGRAM,
  VRF_QUEUE
} from "./Program.ts"
import { Chain, type Ran, Refused, Solana, type TxError } from "./Solana.ts"

// Fakes for tests: everything a test doesn't override dies loudly if it's called.

const unused = (what: string) => () => Effect.die(`${what} was not expected in this test`)

export const fakeBitrefill = (overrides: Partial<Bitrefill["Service"]> = {}) =>
  Bitrefill.of({
    guest: false,
    search: unused("bitrefill.search"),
    browse: unused("bitrefill.browse"),
    popular: unused("bitrefill.popular"),
    logo: () => ({}),
    listings: unused("bitrefill.listings"),
    listing: unused("bitrefill.listing"),
    voucher: unused("bitrefill.voucher"),
    order: unused("bitrefill.order"),
    delivery: unused("bitrefill.delivery"),
    invoice: unused("bitrefill.invoice"),
    orderLimit: () => Effect.succeed({ used: 0, reopensAt: undefined }),
    ...overrides
  })

/**
 * Our guest clients, faked: these, the newest last (push one to stand for a renewal), each logging in as "guest-login".
 * One past its `expiresAt` is gone, as in GuestClient.ts. Nothing is registered.
 */
export const fakeGuestClient = (
  clients: Array<Client> = [{ id: "luckout-client", secret: "client-secret", expiresAt: 0 }],
  o: { fail?: () => boolean } = {}
) => {
  let made = 0
  return GuestClient.of({
    newest: () => clients.at(-1),
    byId: (id) => clients.find((c) => c.id === id && !(c.expiresAt && c.expiresAt * 1000 <= Date.now())),
    token: () => Effect.succeed("guest-login"),
    // Each customer's own login (OrderLogins.ts): "customer-login-1", "customer-login-2"..., lasting 6 hours.
    mint: () =>
      Effect.suspend(() =>
        o.fail?.()
          ? Effect.fail(new BitrefillUnavailable({ message: "Bitrefill guest login failed: HTTP 503" }))
          : Effect.succeed({ token: `customer-login-${++made}`, expiresIn: 21_600 })
      )
  })
}

/**
 * Bitrefill's price client, faked: each login is "visitor-login-1", "visitor-login-2"... lasting 6 hours. `made` counts
 * them and `asked` every try. `fail` makes logins fail, as when Bitrefill refuses or doesn't answer; `slow` makes each
 * take 20 real milliseconds, so two at once would overlap.
 */
export const fakePriceClient = (o: { fail?: () => boolean; slow?: boolean } = {}) => {
  const made = { count: 0, asked: 0 }
  const layer = Layer.succeed(
    PriceClient,
    PriceClient.of({
      mint: () =>
        Effect.promise(() => new Promise((r) => setTimeout(r, o.slow ? 20 : 0))).pipe(
          Effect.andThen(Effect.suspend(() => {
            made.asked += 1
            return o.fail?.()
              ? Effect.fail(new BitrefillUnavailable({ message: "Bitrefill guest login failed: HTTP 503" }))
              : Effect.sync(() => ({ token: `visitor-login-${++made.count}`, expiresIn: 21_600 }))
          }))
        )
    })
  )
  return { made, layer }
}

/** The real Lookups on a faked price client (fakePriceClient) and Alerts into `said`; needs a database. */
export const lookupsWith = (price = fakePriceClient(), said: Array<string> = []) =>
  Lookups.layer.pipe(Layer.provide(price.layer), Layer.provide(alertsInto(said)))

/** The real OrderLogins on a faked order client (fakeGuestClient) and Alerts into `said`; needs a database. */
export const orderLoginsWith = (guest = fakeGuestClient(), said: Array<string> = []) =>
  OrderLogins.layer.pipe(Layer.provide(Layer.succeed(GuestClient, guest)), Layer.provide(alertsInto(said)))

/** Alerts that only keep what the admins would hear, in `said`. */
export const alertsInto = (said: Array<string> = []) =>
  Layer.succeed(
    Alerts,
    Alerts.of({ admin: (t) => Effect.sync(() => void said.push(plain(t))), customer: () => Effect.succeed(true) })
  )

/**
 * Bitrefill's OAuth endpoints, faked at fetch (Connect.ts). A code, or a refresh token, buys the next tokens:
 * "access-1"/"refresh-1", then "access-2"/"refresh-2"... The code's access token lasts `firstExpiresIn`
 * seconds and renewed ones 6 hours. Each refresh token works once, as at Bitrefill, and after `lapse()` none
 * does. A refresh takes 50 ms, so two at once would overlap. `calls` lists each request.
 */
export const fakeBitrefillOAuth = (firstExpiresIn = 6 * 3600) => {
  const calls: Array<{ path: string; params: URLSearchParams }> = []
  let issued = 0
  let lapsed = false
  const spent = new Set<string>()
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input instanceof Request ? input.url : input)).pathname
    const params = new URLSearchParams(
      typeof init?.body === "string" ? init.body : new TextDecoder().decode(init?.body as Uint8Array)
    )
    calls.push({ path, params })
    if (path === "/oauth/mcp/revoke") return new Response(null, { status: 200 })
    if (path !== "/oauth/mcp/token") throw new Error(`unexpected request to ${path}`)
    if (params.get("grant_type") === "refresh_token") {
      await new Promise((r) => setTimeout(r, 50))
      const old = params.get("refresh_token") ?? ""
      if (lapsed || spent.has(old)) return Response.json({ error: "invalid_grant" }, { status: 400 })
      spent.add(old)
    }
    issued++
    const expiresIn = params.get("grant_type") === "authorization_code" ? firstExpiresIn : 6 * 3600
    return Response.json({
      access_token: `access-${issued}`,
      refresh_token: `refresh-${issued}`,
      expires_in: expiresIn,
      token_type: "Bearer"
    })
  }) as typeof globalThis.fetch
  return {
    fetch,
    calls,
    lapse: () => void (lapsed = true),
    grants: (type: string) => calls.filter((c) => c.params.get("grant_type") === type)
  }
}

// ---------- Solana on LiteSVM (ADR-0015) ----------
// The real program (programs/target/deploy/luckout.so, from `anchor build`) and MagicBlock's real VRF program and queue
// (programs/fixtures.sh), in-process. Only MagicBlock's answer is stood in for: `answer` runs our real callback as
// MagicBlock's program would, after a proof check that programs/luckout/tests runs for real. Each test makes its own world.

export interface SolanaWorld {
  readonly svm: LiteSVM
  readonly chain: Chain["Service"]
  readonly program: Program
  readonly owner: Keypair
  readonly operator: Keypair
  readonly feePayer: Keypair
  readonly payWallet: Keypair
  readonly mint: PublicKey
  /** The Pay Wallet's USDC account. */
  readonly payWalletUsdc: PublicKey
  /** Config for the Solana layer: these keys, this program, localnet. */
  readonly env: Record<string, string>
  /** Sends a transaction the fee payer pays, signed by anyone else too (customers, the owner); returns its signature. */
  readonly send: (ixs: ReadonlyArray<TransactionInstruction>, signers: ReadonlyArray<Keypair>) => string
  readonly tokenAccount: (owner: PublicKey, amount: bigint) => PublicKey
  readonly tokens: (account: PublicKey) => bigint
  readonly give: (account: PublicKey, amount: bigint) => void
  /** A customer who has made the one-time approval and opened their account; returns their wallet and USDC account. */
  readonly shopper: (mode?: Mode) => { readonly wallet: Keypair; readonly usdc: PublicKey }
  /**
   * MagicBlock answers a Checkout's round: our `store_randomness` runs as their program calls it (signing as our VRF
   * identity, unchecked here), and the transaction is kept as theirs would land, with the input and `output`.
   */
  readonly answer: (
    checkout: PublicKey,
    round: number,
    output?: Uint8Array
  ) => { readonly signature: string; readonly value: Buffer }
  readonly warp: (seconds: number) => void
  /** Moves the chain past every blockhash handed out so far. */
  readonly expire: () => void
}

const ROOT = new URL("../../../programs/", import.meta.url)
const TOKEN_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA")

const mintData = (authority: PublicKey) => {
  const d = Buffer.alloc(82)
  d.writeUInt32LE(1, 0)
  authority.toBuffer().copy(d, 4)
  d[44] = 6
  d[45] = 1
  return d
}

const tokenData = (mint: PublicKey, owner: PublicKey, amount: bigint) => {
  const d = Buffer.alloc(165)
  mint.toBuffer().copy(d, 0)
  owner.toBuffer().copy(d, 32)
  d.writeBigUInt64LE(amount, 64)
  d[108] = 1
  return d
}

const kitTx = getTransactionDecoder()

const txError = (e: unknown): TxError => {
  const inner = (e as { err?: () => unknown })?.err?.()
  const code = (inner as { code?: number } | undefined)?.code
  return { ...(typeof code === "number" ? { code } : {}), text: String(e) }
}

/** What a transaction's own instructions were, from its bytes. */
const outerOf = (bytes: Uint8Array) => {
  const m = VersionedTransaction.deserialize(bytes).message
  return m.compiledInstructions.map((ix) => ({
    program: m.staticAccountKeys[ix.programIdIndex]!,
    accounts: ix.accountKeyIndexes.map((i) => m.staticAccountKeys[i]!),
    data: Buffer.from(ix.data)
  }))
}

const ranFrom = (meta: TransactionMetadata, error: TxError | undefined): Ran => ({
  error,
  logs: meta.logs(),
  inner: meta.innerInstructions().flat().map((i) => i.instruction().data()),
  returnData: meta.returnData().data().length > 0 ? Buffer.from(meta.returnData().data()) : undefined,
  units: Number(meta.computeUnitsConsumed())
})

export const solanaWorld = (): SolanaWorld => {
  const svm = new LiteSVM()
  const program = programAt(IDL_PROGRAM_ID)
  svm.addProgram(address(program.id.toBase58()), readFileSync(new URL("target/deploy/luckout.so", ROOT)))
  svm.addProgram(
    address(VRF_PROGRAM.toBase58()),
    readFileSync(new URL("luckout/tests/fixtures/magicblock_vrf.so", ROOT))
  )
  const put = (key: PublicKey, owner: PublicKey, data: Uint8Array, lamports = 10_000_000_000n) =>
    svm.setAccount({
      address: address(key.toBase58()),
      data,
      executable: false,
      lamports: kitLamports(lamports),
      programAddress: address(owner.toBase58()),
      space: BigInt(data.length)
    })
  // MagicBlock's queue as on mainnet, emptied of whatever it held when copied.
  const queue = JSON.parse(readFileSync(new URL("luckout/tests/fixtures/magicblock_queue.json", ROOT), "utf8"))
  const queueData = Buffer.from(queue.account.data[0], "base64")
  if (queue.pubkey !== VRF_QUEUE.toBase58()) throw new Error("the fixture isn't MagicBlock's queue")
  queueData.fill(0, 8, 16)
  put(VRF_QUEUE, VRF_PROGRAM, queueData, BigInt(queue.account.lamports))

  const [owner, operator, feePayer, payWallet] = [
    Keypair.generate(),
    Keypair.generate(),
    Keypair.generate(),
    Keypair.generate()
  ]
  for (const k of [owner.publicKey, operator.publicKey, feePayer.publicKey, VRF_ORACLE]) {
    svm.airdrop(address(k.toBase58()), kitLamports(100_000_000_000n))
  }

  // LiteSVM deploys with no upgrade authority: make the owner the program's, as `initialize` requires.
  const pd = svm.getAccount(address(program.programData.toBase58()))
  if (!pd.exists) throw new Error("program data missing")
  const pdData = Buffer.from(pd.data)
  pdData[12] = 1
  owner.publicKey.toBuffer().copy(pdData, 13)
  svm.setAccount({ ...pd, data: pdData })

  const mint = Keypair.generate().publicKey
  put(mint, TOKEN_ID, mintData(owner.publicKey), 1_461_600n)
  const tokenAccount = (o: PublicKey, amount: bigint) => {
    const k = Keypair.generate().publicKey
    put(k, TOKEN_ID, tokenData(mint, o, amount), 2_039_280n)
    return k
  }
  const tokens = (k: PublicKey) => {
    const a = svm.getAccount(address(k.toBase58()))
    return a.exists ? Buffer.from(a.data).readBigUInt64LE(64) : 0n
  }
  const give = (k: PublicKey, amount: bigint) => {
    const a = svm.getAccount(address(k.toBase58()))
    if (!a.exists) throw new Error("no such token account")
    const d = Buffer.from(a.data)
    d.writeBigUInt64LE(d.readBigUInt64LE(64) + amount, 64)
    svm.setAccount({ ...a, data: d })
  }

  let height = 1_000
  const landed = new Map<string, Ran>()
  /** Each account's landed transactions, newest first, as getSignaturesForAddress lists them. */
  const byAccount = new Map<string, Array<string>>()
  /** The token accounts among `bytes`' accounts, as they stand: read before and after it runs, for its token changes. */
  const tokenState = (bytes: Uint8Array) =>
    new Map(
      VersionedTransaction.deserialize(bytes).message.staticAccountKeys.flatMap((k) => {
        const a = svm.getAccount(address(k.toBase58()))
        if (!a.exists || String(a.programAddress) !== TOKEN_ID.toBase58() || a.data.length !== 165) return []
        const d = Buffer.from(a.data)
        return [
          [k.toBase58(), {
            mint: new PublicKey(d.subarray(0, 32)),
            owner: new PublicKey(d.subarray(32, 64)),
            amount: d.readBigUInt64LE(64)
          }] as const
        ]
      })
    )
  const record = (signature: string, bytes: Uint8Array, ran: Ran, before: ReturnType<typeof tokenState>) => {
    const message = VersionedTransaction.deserialize(bytes).message
    const after = tokenState(bytes)
    const tokens = message.staticAccountKeys.flatMap((k) => {
      const [was, now] = [before.get(k.toBase58()), after.get(k.toBase58())]
      const t = now ?? was
      const change = (now?.amount ?? 0n) - (was?.amount ?? 0n)
      return t && change !== 0n ? [{ account: k, owner: t.owner, mint: t.mint, change }] : []
    })
    landed.set(signature, {
      outer: outerOf(bytes),
      signers: message.staticAccountKeys.slice(0, message.header.numRequiredSignatures),
      tokens,
      ...ran,
      time: Number(svm.getClock().unixTimestamp)
    })
    for (const k of message.staticAccountKeys) {
      byAccount.set(k.toBase58(), [signature, ...(byAccount.get(k.toBase58()) ?? [])])
    }
  }
  const chain = Chain.of({
    lookEvery: "1 millis",
    // Read when run, as the RPC does: Solana.config is one Effect made at start and run on every read.
    accounts: (keys) =>
      Effect.sync(() => keys.map((k) => {
        const a = svm.getAccount(address(k.toBase58()))
        return a.exists
          ? { owner: new PublicKey(a.programAddress), lamports: BigInt(a.lamports), data: Buffer.from(a.data) }
          : undefined
      })),
    blockhash: Effect.sync(() => ({ blockhash: svm.latestBlockhash(), lastValidBlockHeight: height + 150 })),
    blockHeight: Effect.sync(() => height),
    submit: (bytes) =>
      Effect.suspend(() => {
        const signature = base58.encode(bytes.subarray(1, 65))
        if (landed.has(signature)) return Effect.void
        const before = tokenState(bytes)
        const res = svm.sendTransaction(kitTx.decode(bytes))
        if (res instanceof FailedTransactionMetadata) {
          return Effect.fail(new Refused({ error: txError(res.err()), logs: res.meta().logs() }))
        }
        record(signature, bytes, ranFrom(res, undefined), before)
        return Effect.void
      }),
    landed: (signature) => Effect.sync(() => landed.get(signature)),
    simulate: (bytes, watch = []) =>
      Effect.sync(() => {
        // As the RPC simulates: signatures unchecked, so a transaction still waiting for its signers can be tried, and on
        // the newest blockhash (replaceRecentBlockhash).
        const tx = VersionedTransaction.deserialize(bytes)
        tx.message.recentBlockhash = svm.latestBlockhash()
        svm.withSigverify(false)
        const res = svm.simulateTransaction(kitTx.decode(tx.serialize()))
        svm.withSigverify(true)
        if (res instanceof FailedTransactionMetadata) {
          return { ...ranFrom(res.meta(), txError(res.err())), accounts: watch.map(() => undefined) }
        }
        const post = new Map(res.postAccounts().map((a) => [String(a.address), a]))
        return {
          ...ranFrom(res.meta(), undefined),
          accounts: watch.map((k) => {
            const now = svm.getAccount(address(k.toBase58()))
            const a = post.get(k.toBase58()) ?? (now.exists ? now : undefined)
            return a && a.lamports > 0n
              ? { owner: new PublicKey(a.programAddress), lamports: BigInt(a.lamports), data: Buffer.from(a.data) }
              : undefined
          })
        }
      }),
    balance: (k) => Effect.sync(() => BigInt(svm.getBalance(address(k.toBase58())) ?? 0n)),
    signatures: (key, limit, until) =>
      Effect.sync(() => {
        const all = byAccount.get(key.toBase58()) ?? []
        const end = until === undefined ? -1 : all.indexOf(until)
        return (end >= 0 ? all.slice(0, end) : all).slice(0, limit)
      })
  })

  const send = (ixs: ReadonlyArray<TransactionInstruction>, signers: ReadonlyArray<Keypair>) => {
    const tx = new Transaction({
      feePayer: feePayer.publicKey,
      blockhash: svm.latestBlockhash(),
      lastValidBlockHeight: height + 150
    }).add(
      ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
      ...ixs
    )
    tx.sign(feePayer, ...signers.filter((s) => !s.publicKey.equals(feePayer.publicKey)))
    const bytes = tx.serialize()
    const before = tokenState(bytes)
    const res = svm.sendTransaction(kitTx.decode(bytes))
    if (res instanceof FailedTransactionMetadata) throw new Error(`${res.err()}\n${res.meta().logs().join("\n")}`)
    const signature = base58.encode(tx.signature!)
    record(signature, bytes, ranFrom(res, undefined), before)
    svm.expireBlockhash()
    return signature
  }

  const payWalletUsdc = tokenAccount(payWallet.publicKey, 0n)
  const ownerUsdc = tokenAccount(owner.publicKey, 10_000_000_000n)
  send(
    [
      program.instruction(
        "initialize",
        {
          owner: owner.publicKey,
          config: program.config,
          vault_authority: program.vaultAuthority,
          vault: program.vault,
          usdc_mint: mint,
          pay_wallet: payWalletUsdc,
          program: program.id,
          program_data: program.programData
        },
        { operator: operator.publicKey }
      ),
      program.instruction(
        "fund_reserve",
        { owner: owner.publicKey, config: program.config, from: ownerUsdc, vault: program.vault },
        { amount: 1_000_000_000n }
      )
    ],
    [owner]
  )

  const shopper = (mode: Mode = { kind: "Normal" }) => {
    const wallet = Keypair.generate()
    const usdc = tokenAccount(wallet.publicKey, 0n)
    const approve = new TransactionInstruction({
      programId: TOKEN_ID,
      keys: [
        { pubkey: usdc, isSigner: false, isWritable: true },
        { pubkey: program.vaultAuthority, isSigner: false, isWritable: false },
        { pubkey: wallet.publicKey, isSigner: true, isWritable: false }
      ],
      data: Buffer.concat([Uint8Array.of(4), Buffer.from(new BigUint64Array([2n ** 64n - 1n]).buffer)])
    })
    send(
      [
        approve,
        program.instruction(
          "open",
          {
            wallet: wallet.publicKey,
            payer: feePayer.publicKey,
            config: program.config,
            customer: program.customer(wallet.publicKey)
          },
          { default_mode: mode }
        )
      ],
      [wallet]
    )
    return { wallet, usdc }
  }

  const answer = (checkout: PublicKey, round: number, output: Uint8Array = randomBytes(32)) => {
    const account = program.randomness(checkout, round)
    const a = svm.getAccount(address(account.toBase58()))
    if (!a.exists) throw new Error("MagicBlock has no such request")
    // Randomness { layout, bump, payer, input, value, filled } after its discriminator.
    const input = Buffer.from(a.data.subarray(42, 74))
    const value = createHash("sha256").update(output).digest()
    const identity = PublicKey.findProgramAddressSync([Buffer.from("identity"), program.id.toBuffer()], VRF_PROGRAM)[0]
    const tx = new Transaction({
      feePayer: feePayer.publicKey,
      blockhash: svm.latestBlockhash(),
      lastValidBlockHeight: height + 150
    }).add(
      program.instruction("store_randomness", { vrf_identity: identity, randomness: account }, { randomness: value })
    )
    tx.partialSign(feePayer)
    const bytes = tx.serialize({ requireAllSignatures: false, verifySignatures: false })
    const before = tokenState(bytes)
    svm.withSigverify(false)
    const res = svm.sendTransaction(kitTx.decode(bytes))
    svm.withSigverify(true)
    if (res instanceof FailedTransactionMetadata) throw new Error(`${res.err()}\n${res.meta().logs().join("\n")}`)
    const signature = base58.encode(tx.signature!)
    // As MagicBlock's answer lands: one provide_randomness with the input, output and proof (here zeros), our account last.
    const oracleData = PublicKey.findProgramAddressSync([Buffer.from("oracle"), VRF_ORACLE.toBuffer()], VRF_PROGRAM)[0]
    const provide = Buffer.concat([Uint8Array.of(4, 0, 0, 0, 0, 0, 0, 0), input, output, Buffer.alloc(96)])
    record(signature, bytes, {
      ...ranFrom(res, undefined),
      outer: [{
        program: VRF_PROGRAM,
        accounts: [VRF_ORACLE, identity, oracleData, VRF_QUEUE, program.id, account],
        data: provide
      }]
    }, before)
    svm.expireBlockhash()
    return { signature, value }
  }

  const warp = (seconds: number) => {
    const c = svm.getClock()
    c.unixTimestamp += BigInt(seconds)
    c.slot += 1n
    svm.setClock(c)
  }

  const secret = (k: Keypair) => base58.encode(k.secretKey)
  return {
    svm,
    chain,
    program,
    owner,
    operator,
    feePayer,
    payWallet,
    mint,
    payWalletUsdc,
    env: {
      SOLANA_CLUSTER: "localnet",
      SOLANA_PROGRAM_ID: program.id.toBase58(),
      SOLANA_OPERATOR_SECRET_KEY: secret(operator),
      SOLANA_FEE_PAYER_SECRET_KEY: secret(feePayer),
      SOLANA_PAY_WALLET_SECRET_KEY: secret(payWallet)
    },
    send,
    tokenAccount,
    tokens,
    give,
    shopper,
    answer,
    warp,
    expire: () => {
      svm.expireBlockhash()
      height += 151
    }
  }
}

/** The Solana service over a world's LiteSVM chain, configured with its keys. */
export const solanaLayer = (world: SolanaWorld) =>
  Solana.layer.pipe(
    Layer.provide(Layer.succeed(Chain, world.chain)),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(world.env)))
  )

/** A wallet holding `usdc` in a USDC account of its own: Bitrefill's, the owner's, an exchange's. */
export const usdcWallet = (world: SolanaWorld, usdc = 0n) => {
  const key = Keypair.generate()
  return { key, usdc: world.tokenAccount(key.publicKey, usdc) }
}

/** A USDC transfer as a wallet sends one, signed by `from`'s owner; returns its signature. */
export const sendUsdc = (
  world: SolanaWorld,
  from: { readonly key: Keypair; readonly usdc: PublicKey },
  to: PublicKey,
  amount: bigint
) =>
  world.send([createTransferCheckedInstruction(from.usdc, world.mint, to, from.key.publicKey, amount, 6)], [from.key])

/**
 * A checkout whose invoice the Pay Wallet paid to `payTo` (the payment lands now) and whose cards ended as `cards` says,
 * paid `hoursAgo` by our database's clock; returns its id and our payment's signature.
 */
export const paidCheckout = (
  world: SolanaWorld,
  o: {
    readonly invoice: string
    readonly payTo: { readonly key: Keypair; readonly usdc: PublicKey }
    readonly amount: bigint
    readonly cards: ReadonlyArray<readonly [step: string, price: bigint]>
    readonly hoursAgo?: number
  }
) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const signature = sendUsdc(world, { key: world.payWallet, usdc: world.payWalletUsdc }, o.payTo.usdc, o.amount)
    const [co] = yield* sql<{ id: string }>`
      INSERT INTO checkouts (account_id, step, invoice_id, pay_to, pay_amount, pay_tx, ordered_at)
      VALUES ('alice', 'done', ${o.invoice}, ${o.payTo.key.publicKey.toBase58()}, ${Number(o.amount)}, ${
        JSON.stringify({ signature, bytes: "", lastValidBlockHeight: 0 })
      }::jsonb,
              now() - make_interval(hours => ${o.hoursAgo ?? 1}))
      RETURNING id`
    for (const [i, [step, price]] of o.cards.entries()) {
      yield* sql`INSERT INTO purchases (checkout_id, position, account_id, idempotency_key, voucher_id, voucher_name, package_value, reference_price, step, invoice_id)
                 VALUES (${co!.id}, ${i}, 'alice', ${crypto.randomUUID()}, 'amazon-us', 'Card', '10', ${
                   Number(price)
                 }, ${step}, ${o.invoice})`
    }
    return { id: co!.id, payment: signature }
  }).pipe(Effect.orDie)
