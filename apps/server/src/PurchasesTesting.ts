import { BitrefillUnavailable, type Mode, NewPurchase, ShopStatus, Voucher } from "@luckout/api"
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync
} from "@solana/spl-token"
import { Keypair, PublicKey, Transaction, type TransactionInstruction, VersionedTransaction } from "@solana/web3.js"
import { ConfigProvider, Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { SqlClient } from "effect/sql"
import { Alerts, plain } from "./Alerts.ts"
import { Bitrefill, type CardDelivery, type InvoiceFacts, matchOrders, type Order } from "./Bitrefill.ts"
import { Connect } from "./Connect.ts"
import { GuestClient } from "./GuestClient.ts"
import { DbMemory } from "./Db.ts"
import {
  base58,
  type Card as ChainCard,
  type Checkout,
  type Config as ProgramConfig,
  type Customer,
  decodeAccount,
  type DrawEvent,
  idl,
  type ProgramEvent,
  TOKEN_PROGRAM
} from "./Program.ts"
import { Purchases } from "./Purchases.ts"
import { Sales } from "./Sales.ts"
import {
  Chain,
  type Cosigner,
  type Outcome,
  type Refused,
  type Signed,
  type SignerName,
  Solana,
  SolanaUnavailable
} from "./Solana.ts"
import {
  fakeBitrefill,
  fakeBitrefillOAuth,
  fakeGuestClient,
  solanaLayer,
  solanaWorld,
  type SolanaWorld
} from "./testing.ts"
import { Verifier, VerifierRefused, VerifierUnavailable } from "./Verifier.ts"

// The world the Purchases tests (Purchases*.test.ts) run in: an in-memory database and the real program on LiteSVM
// (MagicBlock's VRF program and queue too, with its answers stood in for: testing.ts), with Bitrefill faked.
process.env.REDEMPTION_KEY = "11".repeat(32)

export const USDC = 1_000_000
/** The VRF output MagicBlock's oracle answers with. */
export const OUTPUT = Uint8Array.from({ length: 32 }, (_, i) => (i * 37 + 11) % 256)
/** Each Game Version's Risk Premium: with the world's reserve, a Lucky Buy plays its card's whole price at it, rounded up. */
export const PREMIUM_BPS = [1_000, 2_000, 5_000]

/** "down": the RPC doesn't answer, so nothing is signed. "crash": the server dies after saving the signed transaction, before sending it (once). */
export type Fault = "down" | "crash"

export const setOperator = (sw: SolanaWorld, operator: PublicKey) =>
  void sw.send(
    [sw.program.instruction("set_operator", { owner: sw.owner.publicKey, config: sw.program.config }, { operator })],
    [sw.owner]
  )

export const world = (opts: {
  /** The customer's Balance, micro-USDC ($500 unless set); null: they never made the one-time approval. */
  balance?: number | null
  /** Their Spending Limits, if not the program's defaults. */
  limits?: { perPurchase: number; daily: number }
  /** The mode the customer buys in. */
  mode?: Mode
  /** A real card (mainnet) instead of a free test card. */
  real?: boolean
  price?: number
  /** The Pay Wallet's USDC ($1000 unless set). */
  float?: number
  /** The owner's daily repay cap, which advances share with settle ($500 unless set; 0: no advance can be made). */
  repayCap?: number
  orders?: Array<Order["_tag"]>
  /** Guest checkout (ADR-0012): orders are invoices the Pay Wallet pays, each to a fresh wallet. */
  guest?: boolean
  /** What a guest invoice costs; the cards' prices unless set. */
  invoiceAmount?: number
  /** Bitrefill's OAuth endpoints, for customers who connect their own Bitrefill account. */
  oauth?: ReturnType<typeof fakeBitrefillOAuth>
  /** Why an order tagged "Refused" is refused; a lapsed login (401) unless set. */
  refusal?: string
  /** Bitrefill takes this long (ms) to deliver. */
  deliveryDelay?: number
  /** How long a buy request waits (ms) before answering "pending". */
  requestWait?: number
  /** Bitrefill has no such card: every price lookup fails. */
  noCard?: boolean
  /** Bitrefill's lookups are used up for this minute: every price lookup is turned away. */
  pricesBusy?: boolean
  /** For each delivery poll, the order in which Bitrefill lists the invoice's orders (cart order unless set). */
  listed?: Array<ReadonlyArray<number>>
  /**
   * Where each order of the invoice is at each delivery poll, one list per poll, in cart order; delivered unless set.
   * "NoCode": delivered with Redemption Data that holds neither a code nor a link.
   */
  deliveries?: Array<Array<"Delivered" | "Failed" | "Pending" | "NoCode">>
  /** What else Bitrefill says about the invoice at every delivery poll; nothing unless set. */
  invoice?: InvoiceFacts
  /** Bitrefill can't be reached (or is rate limiting us) for this call: its outcome is unknown. */
  bitrefillDown?: "order" | "delivery"
  /** Telegram doesn't take this many customer notices first (it's worth sending them again). */
  telegramDown?: number
  /** Runs as Bitrefill takes its `n`th order: the chain changes under a checkout on its way. */
  onOrder?: (sw: SolanaWorld, n: number) => void
  /** Runs as Bitrefill is asked for the `n`th time where an invoice's cards are: after its payment. */
  onDelivery?: (sw: SolanaWorld, n: number) => void
  /** MagicBlock answers each request as soon as it's made; false leaves it to the test. */
  autoAnswer?: boolean
  /** How long a buy waits for its Draws after delivery (ms); the server's 10 s unless set. */
  drawWait?: number
  /** The chain's clock, in seconds after the real time (where it starts). */
  clock?: number
  /** The owner names a verifier (ADR-0018), which signs, refuses, or doesn't answer. */
  verifier?: "signs" | "refuses" | "down"
} = {}) => {
  const sw = solanaWorld()
  const p = sw.program
  // The server compares the chain's times with its own clock; LiteSVM's starts at 1970.
  const clock = sw.svm.getClock()
  clock.unixTimestamp = BigInt(Math.floor(Date.now() / 1000) + (opts.clock ?? 0))
  sw.svm.setClock(clock)

  const account = (key: PublicKey) => {
    const a = Effect.runSync(sw.chain.accounts([key]))[0]
    return a && a.owner.equals(p.id) && a.data.length > 0 ? a.data : undefined
  }
  /** A customer who made the one-time approval, with `balance` in their Balance. Their account id is their wallet's address. */
  const shopper = (balance: number | null) => {
    if (balance === null) {
      const wallet = Keypair.generate()
      return { wallet, usdc: sw.tokenAccount(wallet.publicKey, 0n), id: wallet.publicKey.toBase58() }
    }
    const s = sw.shopper()
    if (balance > 0) {
      sw.give(s.usdc, BigInt(balance))
      sw.send(
        [
          p.instruction("deposit_for", {
            config: p.config,
            customer: p.customer(s.wallet.publicKey),
            source: s.usdc,
            vault: p.vault,
            vault_authority: p.vaultAuthority
          })
        ],
        []
      )
    }
    return { ...s, id: s.wallet.publicKey.toBase58() }
  }
  type Shopper = ReturnType<typeof shopper>
  const limit = (who: Shopper, perPurchase: number, daily: number) =>
    void sw.send(
      [
        p.instruction(
          "set_limits",
          { wallet: who.wallet.publicKey, config: p.config, customer: p.customer(who.wallet.publicKey) },
          { per_purchase: BigInt(perPurchase), daily: BigInt(daily) }
        )
      ],
      [who.wallet]
    )
  const alice = shopper(opts.balance === undefined ? 500 * USDC : opts.balance)
  const bob = shopper(500 * USDC)
  if (opts.limits) limit(alice, opts.limits.perPurchase, opts.limits.daily)
  sw.give(sw.payWalletUsdc, BigInt(opts.float ?? 1_000 * USDC))
  const owner = (name: string, args: Record<string, unknown>, accounts: Record<string, PublicKey> = {}) =>
    void sw.send([p.instruction(name, { owner: sw.owner.publicKey, config: p.config, ...accounts }, args)], [sw.owner])
  const config = () => decodeAccount<ProgramConfig>("Config", account(p.config)!)
  if (opts.repayCap !== undefined) owner("set_repay_cap", { daily: BigInt(opts.repayCap) })
  const verifierKey = Keypair.generate()
  if (opts.verifier) owner("set_verifier", { verifier: verifierKey.publicKey }, { verifier: p.verifier })

  /** Every transaction sent to the chain, by its instruction, once however often it's sent: "pay" is a Pay Wallet payment. */
  const calls: Array<string> = []
  const nameOf = (program: PublicKey, data: Uint8Array) =>
    program.equals(p.id)
      ? idl.instructions.find((i) => i.discriminator.every((b, j) => data[j] === b))?.name
      : program.equals(TOKEN_PROGRAM)
      ? "pay"
      : undefined
  const sent = new Set<string>()
  // A refused transaction is refused again, as an RPC's preflight would (LiteSVM would call it already processed).
  const refused = new Map<string, Refused>()
  const chain = Chain.of({
    ...sw.chain,
    submit: (bytes) =>
      Effect.suspend(() => {
        const signature = base58.encode(bytes.subarray(1, 65))
        const before = refused.get(signature)
        if (before) return Effect.fail(before)
        if (!sent.has(signature)) {
          sent.add(signature)
          const m = VersionedTransaction.deserialize(bytes).message
          for (const ix of m.compiledInstructions) {
            const name = nameOf(m.staticAccountKeys[ix.programIdIndex]!, ix.data)
            if (name) calls.push(name)
          }
        }
        return sw.chain.submit(bytes).pipe(Effect.catchTag("Refused", (e) => {
          refused.set(signature, e)
          return Effect.fail(e)
        }))
      })
  })

  /** Faults by instruction ("admit", "settle", "pay"...). */
  const faults = new Map<string, Fault>()
  /** How long signing each kind of transaction takes (ms): a slow RPC or wallet. */
  const delays = new Map<string, number>()
  /** The program's events in every transaction the server sent and saw land. */
  const events: Array<ProgramEvent> = []
  const autoAnswer = opts.autoAnswer ?? true
  const observe = (out: Outcome) => {
    for (const e of out.events) {
      events.push(e)
      if (e.name === "DrawRequested" && autoAnswer) {
        sw.answer(e.data.checkout as PublicKey, Number(e.data.round), OUTPUT)
      }
    }
    return out
  }
  const solana = Layer.effect(
    Solana,
    Effect.gen(function*() {
      const real = yield* Solana
      return Solana.of({
        ...real,
        send: <E, C>(
          ixs: ReadonlyArray<TransactionInstruction>,
          signers: ReadonlyArray<SignerName>,
          persist: (s: Signed) => Effect.Effect<void, E>,
          cosign?: Cosigner<C>
        ) =>
          Effect.gen(function*() {
            const name = ixs.map((ix) => nameOf(ix.programId, ix.data)).find(Boolean) ?? "?"
            yield* Effect.sleep(delays.get(name) ?? 0)
            const fault = faults.get(name)
            if (fault === "down") return yield* new SolanaUnavailable({ message: `${name}: fetch failed` })
            if (fault === "crash") faults.delete(name)
            // Saved, it's sent at once, so its first look finds it landed: LiteSVM needs no half-second wait.
            const keep: (s: Signed) => Effect.Effect<void, E | SolanaUnavailable> = fault === "crash"
              ? (s) =>
                Effect.andThen(
                  persist(s),
                  Effect.fail(new SolanaUnavailable({ message: "the server died before sending it" }))
                )
              : (s) => Effect.andThen(persist(s), Effect.ignore(chain.submit(Buffer.from(s.bytes, "base64"))))
            return observe(yield* real.send(ixs, signers, keep, cosign))
          }),
        resume: (signed) => Effect.map(real.resume(signed), observe)
      })
    })
  ).pipe(
    Layer.provide(solanaLayer({ ...sw, chain, env: { ...sw.env, SOLANA_CLUSTER: opts.real ? "mainnet" : "localnet" } }))
  )

  /** What the verifier was asked to sign: the instruction its signature is for, and the invoice token it read with. */
  const cosigned: Array<string> = []
  let verifierMode = opts.verifier
  const verifier = Verifier.of({
    cosigner: (key, invoice) => (transaction) =>
      Effect.suspend(
        (): Effect.Effect<
          { readonly key: PublicKey; readonly signature: Uint8Array },
          VerifierRefused | VerifierUnavailable
        > => {
          const tx = Transaction.from(Buffer.from(transaction, "base64"))
          cosigned.push(
            `${
              tx.instructions.map((ix) => nameOf(ix.programId, ix.data)).find((n) => n === "settle" || n === "advance")
            }:${invoice?.token}`
          )
          if (verifierMode === "down") {
            return Effect.fail(new VerifierUnavailable({ message: "the verifier didn't answer: TimeoutError" }))
          }
          if (verifierMode === "refuses") {
            return Effect.fail(new VerifierRefused({ reason: "no payment of this invoice names this checkout" }))
          }
          tx.partialSign(verifierKey)
          return Effect.succeed({ key, signature: tx.signatures.find((x) => x.publicKey.equals(key))!.signature! })
        }
      )
  })

  const alerts: Array<string> = []
  /** Telegram notices to customers. */
  const notices: Array<string> = []
  const orders = [...(opts.orders ?? [])]
  /** Price lookups made at Bitrefill. */
  let lookups = 0
  /** How many cards each Bitrefill order held. */
  const ordered: Array<number> = []
  /** Each guest invoice's paying address: a fresh wallet. */
  const payees: Array<PublicKey> = []
  const deliveries = [...(opts.deliveries ?? [])]
  const listed = [...(opts.listed ?? [])]
  /** How many cards each invoice holds, as ordered. */
  const invoiceCards = new Map<string, number>()
  let bitrefillDown = opts.bitrefillDown
  let telegramDown = opts.telegramDown ?? 0
  let asked = 0
  let shop = new ShopStatus({ open: true })
  const price = opts.price ?? 10 * USDC
  const mode = opts.mode ?? "normal"
  const voucherId = opts.real ? "amazon-us" : "test-card"
  const bitrefill = fakeBitrefill({
    guest: opts.guest ?? false,
    voucher: () =>
      Effect.suspend(() => {
        lookups++
        if (opts.pricesBusy) {
          return Effect.fail(new BitrefillUnavailable({ message: "Prices are busy right now; try again in a minute" }))
        }
        return opts.noCard
          ? Effect.fail(new BitrefillUnavailable({ message: "No such voucher" }))
          : Effect.succeed(
            new Voucher({
              id: voucherId,
              name: "Card",
              countryCode: "US",
              currency: "USD",
              packages: [{ value: "10", priceMicroUsdc: price }]
            })
          )
      }),
    order: (cart, buyer) =>
      Effect.suspend(() =>
        bitrefillDown === "order"
          ? Effect.fail(new BitrefillUnavailable({ message: "Bitrefill is rate limiting us" }))
          : Effect.void
      ).pipe(
        Effect.andThen(Effect.sync((): Order => {
          calls.push(
            !opts.guest ? "order" : buyer && "token" in buyer ? `order:token:${buyer.token}` : `order:${buyer?.email}`
          )
          ordered.push(cart.length)
          opts.onOrder?.(sw, ordered.length)
          const tag = orders.shift() ?? (opts.guest ? "Invoiced" : "Ordered")
          // A token Bitrefill no longer takes: the tool never ran.
          if (tag === "Refused") return { _tag: "Refused", reason: opts.refusal ?? "HTTP 401 invalid_token" }
          const invoiceId = `inv-${calls.length}`
          invoiceCards.set(invoiceId, cart.length)
          if (tag === "Invoiced") {
            const payTo = Keypair.generate().publicKey
            payees.push(payTo)
            return {
              _tag: "Invoiced",
              invoiceId,
              accessToken: "secret-token",
              payTo: payTo.toBase58(),
              amount: opts.invoiceAmount ?? price * cart.length
            }
          }
          if (tag === "NoCredit") return { _tag: "NoCredit", reason: "Balance too low (INVALID_INPUT)" }
          return { _tag: "Ordered", invoiceId }
        }))
      ),
    // The invoice's orders as Bitrefill lists them, in cart order, each matched to the cards asked about the way
    // Bitrefill.ts matches them: by product and amount, not by place in the list asked about.
    delivery: (invoiceId, token, cart) =>
      bitrefillDown === "delivery"
        ? Effect.fail(new BitrefillUnavailable({ message: `invoice ${invoiceId} is still pending` }))
        : Effect.suspend(() => {
          if (token) calls.push(`delivery:${token}`)
          opts.onDelivery?.(sw, ++asked)
          const poll = deliveries.shift() ?? []
          const order = listed.shift()
          const inCartOrder = Array.from({ length: invoiceCards.get(invoiceId) ?? cart.length }, (_, j) => {
            const state = poll[j] ?? "Delivered"
            const redemption_info: Record<string, unknown> | undefined = state === "Delivered"
              ? { code: `ABC-12${j + 3}`, expirationTime: "2027-03-30T00:00:00.000Z" }
              : state === "NoCode"
              ? { other: "Show this at the till: S3CRET-TEXT" }
              : undefined
            return { order_id: `o-${j}`, status: state, product: { id: voucherId, value: "10" }, redemption_info }
          })
          const invoice = order ? order.map((j) => inCartOrder[j]!) : inCartOrder
          const found = matchOrders(cart, invoice).map((o): CardDelivery =>
            o?.redemption_info
              ? { _tag: "Delivered", orderId: o.order_id, redemption: o.redemption_info }
              : o?.status === "Failed"
              ? { _tag: "Failed", reason: `order ${o.order_id} failed` }
              : { _tag: "Pending" }
          )
          return Effect.succeed({ cards: found, invoice: opts.invoice })
        }).pipe(Effect.delay(opts.deliveryDelay ?? 0))
  })
  const layer = Purchases.layer.pipe(
    Layer.provideMerge(
      Connect.layer.pipe(
        Layer.provide(Layer.succeed(FetchHttpClient.Fetch, (opts.oauth ?? fakeBitrefillOAuth()).fetch))
      )
    ),
    Layer.provide(Layer.mergeAll(
      solana,
      Layer.succeed(Bitrefill, bitrefill),
      Layer.succeed(GuestClient, fakeGuestClient()),
      Layer.succeed(Verifier, verifier),
      Layer.succeed(Sales, Sales.of({ status: Effect.sync(() => shop), setOpen: () => Effect.die("not used") })),
      Layer.succeed(
        Alerts,
        Alerts.of({
          admin: (t) => Effect.sync(() => void alerts.push(plain(t))),
          customer: (_, t) => Effect.sync(() => (notices.push(t), telegramDown-- <= 0))
        })
      )
    )),
    Layer.provideMerge(DbMemory),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({
      env: {
        ...(process.env as Record<string, string>),
        BITREFILL_REDIRECT_URI: "https://api.luckout.test/bitrefill/callback",
        ...(opts.requestWait ? { PURCHASE_REQUEST_WAIT_MS: String(opts.requestWait) } : {}),
        ...(opts.drawWait ? { PURCHASE_DRAW_WAIT_MS: String(opts.drawWait) } : {})
      }
    })))
  )
  /** What the customer confirms: the price, or a Lucky Buy on all of it. */
  const maxPrice = (m: Mode) => m === "normal" ? price : price + Math.ceil(price * PREMIUM_BPS[m.lucky]! / 10_000)
  const buy = (key: string = crypto.randomUUID(), who = alice.id) =>
    Purchases.use((s) =>
      s.create(who, new NewPurchase({ voucherId, value: "10", mode, maxPrice: maxPrice(mode), idempotencyKey: key }))
    )
  /** A Cart of `keys.length` of the card, all in one request. */
  const cart = (keys: ReadonlyArray<string>, who = alice.id) =>
    Purchases.use((s) =>
      s.createCart(
        who,
        keys.map((k) => new NewPurchase({ voucherId, value: "10", mode, maxPrice: maxPrice(mode), idempotencyKey: k }))
      )
    )
  const run = <A, E>(e: Effect.Effect<A, E, Purchases | Connect | SqlClient.SqlClient>) =>
    Effect.runPromise(Effect.scoped(e).pipe(Effect.provide(layer)))
  return {
    sw,
    alice,
    bob,
    calls,
    alerts,
    notices,
    cosigned,
    setVerifier: (m: typeof verifierMode) => void (verifierMode = m),
    ordered,
    payees,
    faults,
    delays,
    buy,
    cart,
    run,
    limit,
    owner,
    config,
    lookups: () => lookups,
    setShop: (s: ShopStatus) => void (shop = s),
    setBitrefillDown: (d: typeof bitrefillDown) => void (bitrefillDown = d),
    withdrawReserve: (amount: bigint) =>
      owner(
        "withdraw_reserve",
        { amount },
        { vault: p.vault, vault_authority: p.vaultAuthority, to: sw.tokenAccount(sw.owner.publicKey, 0n) }
      ),
    customer: (who: Shopper = alice) => decodeAccount<Customer>("Customer", account(p.customer(who.wallet.publicKey))!),
    /** A Checkout account; undefined once it closed. */
    checkout: (address: string | PublicKey) => {
      const d = account(new PublicKey(address))
      return d ? decodeAccount<Checkout>("Checkout", d) : undefined
    },
    /** The USDC a wallet holds where the Pay Wallet pays it (its associated token account). */
    usdcOf: (wallet: PublicKey) => sw.tokens(getAssociatedTokenAddressSync(sw.mint, wallet, true)),
    float: () => sw.tokens(sw.payWalletUsdc),
    admitted: () => events.filter((e) => e.name === "Admitted").flatMap((e) => e.data.cards as Array<ChainCard>),
    settles: () =>
      events.filter((e) => e.name === "Settled").map((e) => ({
        delivered: [...(e.data.delivered as Buffer)],
        failed: [...(e.data.failed as Buffer)]
      })),
    draws: () => events.filter((e) => e.name === "Drawn").map((e) => e.data as unknown as DrawEvent),
    /** What each payment advanced from the Vault (ADR-0016). */
    advances: () => events.filter((e) => e.name === "Advanced").map((e) => Number(e.data.amount as bigint)),
    settledEvents: () => events.filter((e) => e.name === "Settled").map((e) => e.data)
  }
}
export type World = ReturnType<typeof world>
export const balanceOf = (w: World, who = w.alice) => Number(w.customer(who).balance)
export const keys = (n: number) => Array.from({ length: n }, () => crypto.randomUUID())
export const hex = (b: Uint8Array) => Buffer.from(b).toString("hex")

/** A purchase's row as saved. */
export const rowOf = (id: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ step: string; attempts: number; due: boolean; quoted_lucky_amount: string | null }>`
      SELECT p.step, c.attempts, c.next_attempt_at <= now() AS due, p.quoted_lucky_amount::text
      FROM purchases p JOIN checkouts c ON c.id = p.checkout_id WHERE p.id = ${id}`
  ).pipe(Effect.map((r) => r[0]!))
/** Its checkout's row. */
export const checkoutOf = (id: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (
      sql
    ) => sql<
      {
        step: string
        error: string | null
        number: string | null
        address: string | null
        admit_tx: Signed | null
        pay_to: string | null
        pay_tx: Signed | null
      }
    >`
      SELECT c.step, c.error, c.number::text, c.address, c.admit_tx, c.pay_to, c.pay_tx
      FROM checkouts c JOIN purchases p ON p.checkout_id = c.id WHERE p.id = ${id}`
  ).pipe(Effect.map((r) => r[0]!))

/** Steps a card rests at: nothing more happens to it without the reconciler, money, or a human. */
export const RESTING = ["settled", "failed", "rejected", "stuck", "waiting", "restock"]
/** Lets the workflow's own fiber run until the purchase rests, or holds a step for a second (a stalled call). */
export const settled = (id: string) =>
  Effect.gen(function*() {
    let last = ""
    let since = Date.now()
    for (let i = 0; i < 600; i++) {
      const { step } = yield* rowOf(id)
      if (RESTING.includes(step)) return step
      if (step !== last) [last, since] = [step, Date.now()]
      else if (Date.now() - since > 1_000) return step
      yield* Effect.sleep("25 millis")
    }
    return last
  })
/** Waits (up to 15 seconds) for `ready`. */
export const until = <E, R>(ready: Effect.Effect<boolean, E, R>, what: string) =>
  Effect.gen(function*() {
    for (let i = 0; i < 600; i++) {
      if (yield* ready) return
      yield* Effect.sleep("25 millis")
    }
    return yield* Effect.die(`never: ${what}`)
  })
export const stepIs = (want: string) =>
  until(
    Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => Effect.map(sql<{ step: string }>`SELECT step FROM purchases`, (r) => r[0]?.step === want)
    ),
    want
  )
/** Makes every open checkout due, as 30 seconds of waiting would, then runs one reconciler pass. */
export const reconcilePass = Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  yield* sql`UPDATE checkouts SET updated_at = now() - interval '1 minute', next_attempt_at = now()`
  yield* Purchases.use((s) => s.reconcileNow)
})
export const promote = Purchases.use((s) => s.promoteWaiting)
export const get = (who: string, id: string) => Purchases.use((s) => s.get(who, id))
// Guest checkout (ADR-0012): each real card is a guest invoice carrying the customer's Checkout Email, paid exactly
// once from the Pay Wallet.
export const withEmail = (email: string, who: string) => Purchases.use((s) => s.setCheckoutEmail(who, email))
/** Adds `n` cards already bought for an email today, so it's that much nearer Bitrefill's limits. */
export const boughtFor = (who: string, n: number, at = { created: "now()", ordered: "NULL" }) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const [{ email_key }] =
      (yield* sql<{ email_key: string }>`SELECT email_key FROM checkout_emails WHERE account_id = ${who}`) as [
        { email_key: string }
      ]
    for (let i = 0; i < n; i++) {
      yield* sql`WITH co AS (INSERT INTO checkouts (account_id, step) VALUES ('test', 'done') RETURNING id)
                 INSERT INTO purchases (checkout_id, account_id, idempotency_key, voucher_id, voucher_name, package_value, reference_price, step, email_key, invoice_id, created_at, ordered_at)
                 VALUES ((SELECT id FROM co), ${who}, ${`k${i}`}, 'amazon-us', 'Card', '1', 1000000, 'settled', ${email_key}, ${`inv${i}`},
                         ${sql.literal(at.created)}, ${sql.literal(at.ordered)})`
    }
  })

/** A Pay Wallet payment some other run signed, as Purchases signs one. */
export const otherPayment = (w: World, to: PublicKey, amount: bigint): Signed => {
  const { sw } = w
  const ata = getAssociatedTokenAddressSync(sw.mint, to, true)
  const { blockhash, lastValidBlockHeight } = Effect.runSync(sw.chain.blockhash)
  const tx = new Transaction({ feePayer: sw.feePayer.publicKey, blockhash, lastValidBlockHeight }).add(
    createAssociatedTokenAccountIdempotentInstruction(sw.feePayer.publicKey, ata, to, sw.mint),
    createTransferCheckedInstruction(sw.payWalletUsdc, sw.mint, ata, sw.payWallet.publicKey, amount, 6)
  )
  tx.sign(sw.feePayer, sw.payWallet)
  return { signature: base58.encode(tx.signature!), bytes: tx.serialize().toString("base64"), lastValidBlockHeight }
}

export const asGuest = (w: World) => withEmail("alice@example.com", w.alice.id)

// $1.25 cards on Classic play their whole price: one alone plays less than the $2.50 Lucky Checkout the program starts
// with, two reach it exactly, three are over it.
export const SMALL = 1_250_000
export const atNormal = { mode: "normal", referencePrice: SMALL, luckyAmount: 0, maxPrice: SMALL, belowMin: true }
export const plays = { mode: { lucky: 1 }, referencePrice: SMALL, luckyAmount: SMALL, maxPrice: 1_500_000 }
export const quoteOf = (n: number) =>
  Purchases.use((s) =>
    s.quoteCart(Array.from({ length: n }, () => ({ voucherId: "test-card", value: "10", mode: { lucky: 1 } })))
  )
    .pipe(Effect.map((qs) => qs.map((q) => ({ ...q }))))
export const setMin = (w: World, amount: number) =>
  Effect.sync(() => w.owner("set_min_lucky_checkout", { amount: BigInt(amount) }))

// Connect Bitrefill: a customer who logs in to their own Bitrefill account has their cards ordered on it, under its
// limits instead of a guest's, and still paid from the Pay Wallet.

/** Connects `who`'s Bitrefill account the way the browser does: our authorize URL, Bitrefill's redirect back, then the Settings page. */
export const connectAs = (who: string) =>
  Connect.use((c) =>
    Effect.gen(function*() {
      const state = new URL(yield* c.url(who)).searchParams.get("state")!
      const back = new URL(
        yield* c.callback(
          new URLSearchParams({ code: "the-code", state, iss: "https://api.bitrefill.com/oauth/mcp" })
        )
      ).searchParams
      yield* c.finish(who, back.get("code")!, back.get("state")!)
      return back.get("bitrefill")
    })
  )
export const buyerOf = (id: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) =>
      sql<{ buyer: string | null; email_key: string | null }>`SELECT buyer, email_key FROM purchases WHERE id = ${id}`
  ).pipe(Effect.map((r) => r[0]!))
