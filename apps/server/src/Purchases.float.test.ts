import { ShopStatus } from "@luckout/api"
import { PublicKey } from "@solana/web3.js"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import assert from "node:assert/strict"
import { test } from "node:test"
import { TOKEN_PROGRAM } from "./Program.ts"
import { Purchases, retryPurchase } from "./Purchases.ts"
import {
  USDC,
  world,
  balanceOf,
  keys,
  rowOf,
  checkoutOf,
  settled,
  reconcilePass,
  promote,
  get,
  withEmail,
  asGuest
} from "./PurchasesTesting.ts"

// Purchases end to end, the Pay Wallet's float, the verifier and advances. The world they run in: PurchasesTesting.ts.

// ---------- the Pay Wallet's float ----------

test("a checkout the float and the repay cap can't cover waits uncharged while the owner hears the cap is why, and goes on once the float is topped up", async () => {
  const w = world({ real: true, guest: true, price: 12 * USDC, float: 5 * USDC, repayCap: 5 * USDC })
  const r = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    const p = yield* w.buy()
    const before = { calls: [...w.calls], balance: balanceOf(w) }
    w.sw.give(w.sw.payWalletUsdc, 30n * BigInt(USDC))
    yield* promote
    return { first: p.status, before, after: yield* settled(p.id) }
  }))
  assert.equal(r.first, "waiting")
  assert.deepEqual(r.before, { calls: [], balance: 500 * USDC }, "nothing signed or charged while waiting")
  assert.match(
    w.alerts.join(" "),
    /A checkout is waiting for money: The Pay Wallet's float is \$7\.00 short of a \$12\.00 checkout, and today's repay cap can advance only \$5\.00 of that\. The customer isn't charged yet/
  )
  assert.equal(r.after, "settled")
  assert.equal(w.usdcOf(w.payees[0]!), 12_000_000n)
  assert.deepEqual(
    [w.float(), w.config().proceeds],
    [28_000_000n, 7_000_000n],
    "paid, then repaid up to the cap; the rest waits as Proceeds"
  )
})

test("a checkout that waits too long is cancelled, and nothing was charged", async () => {
  const w = world({ real: true, guest: true, price: 12 * USDC, float: 0, repayCap: 0 })
  const p = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    const sql = yield* SqlClient.SqlClient
    const p = yield* w.buy()
    yield* sql`UPDATE checkouts SET created_at = now() - interval '61 minutes'`
    yield* promote
    return yield* get(w.alice.id, p.id)
  }))
  assert.equal(p.status, "rejected")
  assert.match(p.error ?? "", /weren't charged/)
  assert.deepEqual(w.calls, [])
  assert.equal(balanceOf(w), 500 * USDC)
})

test("two checkouts can never count on the same float, nor on the same room in the repay cap", async () => {
  const w = world({ real: true, guest: true, float: 10 * USDC, repayCap: 5 * USDC })
  const statuses = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    yield* withEmail("bob@example.com", w.bob.id)
    const ps = yield* Effect.all([w.buy(), w.buy(undefined, w.bob.id)], { concurrency: 2 })
    return ps.map((p) => p.status).sort()
  }))
  assert.deepEqual(statuses, ["delivered", "waiting"])
})

// ---------- the verifier (ADR-0018) ----------

test("every payment names its Checkout; with a verifier, a settlement that confirms a card is signed by it too, with the invoice", async () => {
  const w = world({ real: true, guest: true, verifier: "signs" })
  const r = await w.run(Effect.gen(function*() {
    yield* asGuest(w)
    const p = yield* w.buy()
    const co = yield* checkoutOf(p.id)
    const paid = Effect.runSync(w.sw.chain.landed(co.pay_tx!.signature))!
    return { p, address: co.address, transfer: paid.outer!.find((ix) => ix.program.equals(TOKEN_PROGRAM))! }
  }))
  assert.equal(r.p.status, "delivered")
  assert.deepEqual(
    r.transfer.accounts.slice(4).map(String),
    [r.address],
    "read-only, after the transfer's own four accounts"
  )
  assert.deepEqual(w.cosigned, ["settle:secret-token"], "the float paid alone: only the settlement")
  assert.equal(w.float(), 1_000_000_000n, "repaid")
})

test("with a verifier, a payment that advances is signed by it too; if it refuses, nothing is paid and the customer gets it all back", async () => {
  const w = world({ real: true, guest: true, price: 12 * USDC, float: 5 * USDC, verifier: "signs" })
  const p = await w.run(Effect.andThen(asGuest(w), w.buy()))
  assert.equal(p.status, "delivered")
  assert.deepEqual(w.cosigned, ["advance:secret-token", "settle:secret-token"])
  assert.deepEqual(w.advances(), [7 * USDC])

  const no = world({ real: true, guest: true, price: 12 * USDC, float: 5 * USDC, verifier: "refuses" })
  const q = await no.run(Effect.gen(function*() {
    yield* asGuest(no)
    const q = yield* no.buy()
    yield* settled(q.id)
    return yield* get(no.alice.id, q.id)
  }))
  assert.equal(q.status, "failed")
  assert.deepEqual(
    no.calls,
    ["admit", "order:alice@example.com", "settle"],
    "never paid; failing it needed no verifier"
  )
  assert.deepEqual([no.advances(), no.float(), balanceOf(no)], [[], 5_000_000n, 500 * USDC])
  assert.match(
    no.alerts.join(" "),
    /The verifier refused a payment: .*nothing was paid and the customer is refunded in full\..*Reason: no payment of this invoice names this checkout\)/
  )
})

test("the verifier down: the settlement waits with the code showing, and goes through once it answers", async () => {
  const w = world({ real: true, guest: true, verifier: "down" })
  const r = await w.run(Effect.gen(function*() {
    yield* asGuest(w)
    const p = yield* w.buy()
    const waiting = { p, co: yield* checkoutOf(p.id), float: w.float() }
    yield* reconcilePass
    const still = (yield* checkoutOf(p.id)).step
    w.setVerifier("signs")
    yield* reconcilePass
    return { ...waiting, still, after: yield* settled(p.id) }
  }))
  assert.deepEqual(
    [r.p.status, r.p.redemption?.code],
    ["delivered", "ABC-123"],
    "the code shows while the settlement waits"
  )
  assert.equal(r.co.step, "settle")
  assert.match(r.co.error ?? "", /the verifier didn't answer/)
  assert.equal(r.float, 990_000_000n, "paid, not yet repaid")
  assert.equal(r.still, "settle", "tried again, still waiting")
  assert.equal(r.after, "settled")
  assert.equal(w.float(), 1_000_000_000n)
  assert.deepEqual(w.alerts, [], "the Monitor speaks up after 10 minutes, not each try")
})

test("the verifier refuses a settlement: its cards wait for a human, the admins hear at once, and Retry now settles them once the owner removes the verifier", async () => {
  const w = world({ real: true, guest: true, verifier: "refuses" })
  const r = await w.run(Effect.gen(function*() {
    yield* asGuest(w)
    const p = yield* w.buy()
    const stuck = (yield* rowOf(p.id)).step
    const asked = w.cosigned.length
    yield* reconcilePass
    const still = { step: (yield* rowOf(p.id)).step, asked: w.cosigned.length }
    w.owner("set_verifier", { verifier: null }, { verifier: w.sw.program.verifier })
    const back = yield* retryPurchase(p.id)
    yield* reconcilePass
    return { stuck, asked, still, back, after: yield* settled(p.id) }
  }))
  assert.equal(r.stuck, "stuck")
  assert.deepEqual(r.still, { step: "stuck", asked: r.asked }, "never sent again as it is")
  assert.match(
    w.alerts.join(" "),
    /The verifier refused a settlement: .*the Pay Wallet wasn't repaid.*Reason: no payment of this invoice names this checkout\)/
  )
  assert.equal(r.back, "confirm")
  assert.equal(r.after, "settled")
  assert.equal(w.float(), 1_000_000_000n)
})

// ---------- advances (ADR-0016) ----------

test("a checkout bigger than the float is bought at once: its payment advances just what the float lacks, in the same transaction, and settle takes it back", async () => {
  const w = world({ real: true, guest: true, price: 12 * USDC, float: 5 * USDC })
  const r = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    const p = yield* w.buy()
    const sql = yield* SqlClient.SqlClient
    const [co] = yield* sql<{ advance: string }>`SELECT advance::text FROM checkouts`
    return { p, advance: co!.advance }
  }))
  assert.equal(r.p.status, "delivered")
  assert.deepEqual(
    w.calls,
    ["admit", "order:alice@example.com", "advance", "pay", "delivery:secret-token", "settle"],
    "the advance and the payment are one transaction"
  )
  assert.deepEqual(w.advances(), [7 * USDC], "only the shortfall")
  assert.equal(r.advance, String(7 * USDC), "kept with the payment")
  assert.equal(w.usdcOf(w.payees[0]!), 12_000_000n)
  assert.equal(w.settledEvents()[0]!.from_advance, 7_000_000n, "the delivered card's price came from the advance first")
  assert.equal(w.float(), 5_000_000n, "the float is back where it was")
  assert.deepEqual(
    [w.config().advanced, w.config().repaid_today],
    [0n, 12_000_000n],
    "the advance and the repayment both count against the cap"
  )
  assert.equal(balanceOf(w), 488 * USDC)
})

test("an order Bitrefill refuses needs no advance: nothing leaves the Vault early, and the customer gets it all back", async () => {
  const w = world({
    real: true,
    guest: true,
    price: 12 * USDC,
    float: 5 * USDC,
    orders: ["Refused"],
    refusal: "OUT_OF_STOCK"
  })
  const p = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    const p = yield* w.buy()
    return yield* get(w.alice.id, p.id)
  }))
  assert.equal(p.status, "failed")
  assert.deepEqual(w.advances(), [])
  assert.deepEqual([w.float(), w.config().repaid_today], [5_000_000n, 0n])
  assert.equal(balanceOf(w), 500 * USDC)
})

test("one past today's repay cap waits uncharged; once the owner raises the cap it goes, advancing what the float lacks", async () => {
  const w = world({ real: true, guest: true, price: 12 * USDC, float: 5 * USDC, repayCap: 5 * USDC })
  const r = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    const p = yield* w.buy()
    w.owner("set_repay_cap", { daily: 100n * BigInt(USDC) })
    yield* promote
    return { first: p.status, after: yield* settled(p.id) }
  }))
  assert.equal(r.first, "waiting")
  assert.match(w.alerts.join(" "), /repay cap can advance only \$5\.00/)
  assert.equal(r.after, "settled")
  assert.deepEqual(w.advances(), [7 * USDC])
})

test("two checkouts racing for the float both go at once: only what the float lacks for the second is advanced", async () => {
  // Bitrefill is slow to deliver, so both are paid before either is settled and repays the float.
  const w = world({ real: true, guest: true, float: 15 * USDC, deliveryDelay: 300 })
  const r = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    yield* withEmail("bob@example.com", w.bob.id)
    const ps = yield* Effect.all([w.buy(), w.buy(undefined, w.bob.id)], { concurrency: 2 })
    return ps.map((p) => p.status)
  }))
  assert.deepEqual(r, ["delivered", "delivered"])
  assert.deepEqual(w.advances(), [5 * USDC], "the shortfall, once")
  assert.deepEqual(w.payees.map((x) => w.usdcOf(x)), [10_000_000n, 10_000_000n])
  assert.deepEqual([w.float(), w.config().advanced], [15_000_000n, 0n])
})

test("a payment and its advance are one transaction: a crash after it was signed resumes that one, so nothing is advanced or paid twice", async () => {
  const w = world({ real: true, guest: true, price: 12 * USDC, float: 5 * USDC })
  const r = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    w.faults.set("advance", "crash")
    const p = yield* w.buy()
    const saved = yield* checkoutOf(p.id)
    const before = { advanced: w.config().advanced, paid: w.usdcOf(w.payees[0]!) }
    yield* reconcilePass
    return { saved, before, after: yield* settled(p.id) }
  }))
  assert.equal(r.saved.step, "pay")
  assert.ok(r.saved.pay_tx, "signed and saved, then the server died before sending it")
  assert.deepEqual(r.before, { advanced: 0n, paid: 0n }, "nothing had moved")
  assert.equal(r.after, "settled")
  assert.deepEqual(w.advances(), [7 * USDC], "advanced once")
  assert.equal(w.usdcOf(w.payees[0]!), 12_000_000n, "paid once")
  assert.deepEqual(w.calls.filter((c) => c === "advance" || c === "pay"), ["advance", "pay"])
})

test("a card Bitrefill fails after an advance is refunded from the Pay Wallet in its settlement, when the Pay Wallet holds the money", async () => {
  // Money reaches the Pay Wallet (here, Bitrefill's refund) before the card is settled.
  const w = world({
    real: true,
    guest: true,
    price: 12 * USDC,
    float: 5 * USDC,
    deliveries: [["Failed"]],
    onDelivery: (sw) => sw.give(sw.payWalletUsdc, 12n * BigInt(USDC))
  })
  const p = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    const p = yield* w.buy()
    return yield* get(w.alice.id, p.id)
  }))
  assert.equal(p.status, "failed")
  assert.equal(p.refund, undefined, "nothing left owed")
  assert.match(p.error ?? "", /The full amount went back to your balance/)
  assert.deepEqual(w.calls.slice(-2), ["settle", "pay_refund"], "one transaction")
  assert.equal(balanceOf(w), 500 * USDC)
  assert.equal(w.float(), 5_000_000n, "5, +7 advanced, -12 paid, +12 back from Bitrefill, -7 refunded")
  assert.deepEqual([w.config().advanced, w.config().refunds_pending], [0n, 0n])
  assert.match(
    w.alerts.join("\n"),
    /Bitrefill didn't deliver a card: .*I'll tell you when Bitrefill's refund reaches the Pay Wallet\./
  )
})

test("in a cart, delivered cards take the advance first and cards still on their way keep backing it: only the rest is owed, and paid with the settlement", async () => {
  // $25 of the $30 is advanced. Card 0 is delivered and takes $10 of it; card 2, still on its way, backs another $10; so
  // $5 of failed card 1's money is owed from the Pay Wallet, which by then holds it.
  const w = world({
    real: true,
    guest: true,
    float: 5 * USDC,
    deliveries: [["Delivered", "Failed", "Pending"], ["Delivered", "Failed", "Delivered"]],
    onDelivery: (sw, n) => n === 1 && sw.give(sw.payWalletUsdc, 20n * BigInt(USDC))
  })
  const steps = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    const placed = yield* w.cart(keys(3))
    return yield* Effect.forEach(placed, (p) => settled(p.id))
  }))
  assert.deepEqual(steps, ["settled", "failed", "settled"])
  assert.deepEqual(w.advances(), [25 * USDC])
  assert.deepEqual(w.settledEvents().map((e) => [e.from_advance, e.refund_pending]), [
    [10_000_000n, 5_000_000n],
    [10_000_000n, 0n]
  ])
  assert.equal(w.calls.filter((c) => c === "pay_refund").length, 1, "paid in the first settlement")
  assert.equal(balanceOf(w), 480 * USDC, "the failed card's $10 is all back")
  assert.deepEqual([w.float(), w.config().advanced, w.config().refunds_pending], [15_000_000n, 0n, 0n])
})

test("a refund the Pay Wallet can't pay yet waits onchain and the customer sees it's on its way; it's paid before any payment spends that money", async () => {
  const w = world({ real: true, guest: true, price: 12 * USDC, float: 5 * USDC, deliveries: [["Failed"]] })
  const r = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    yield* withEmail("bob@example.com", w.bob.id)
    const placed = yield* w.buy()
    const pending = yield* get(w.alice.id, placed.id)
    const co = yield* checkoutOf(placed.id)
    const owed = w.checkout(co.address!)!.refund_pending
    // Some money comes in, a dollar short of the refund: it's kept for the refund, so Bob's card is advanced in full.
    w.sw.give(w.sw.payWalletUsdc, 6n * BigInt(USDC))
    yield* promote
    const short = yield* get(w.alice.id, placed.id)
    const bobs = yield* w.buy(undefined, w.bob.id)
    w.sw.give(w.sw.payWalletUsdc, 1n * BigInt(USDC))
    yield* promote
    return { pending, owed, short, bobs, paid: yield* get(w.alice.id, placed.id), account: w.checkout(co.address!) }
  }))
  assert.equal(r.pending.status, "failed")
  assert.deepEqual(r.pending.refund, { amount: 7 * USDC })
  assert.match(r.pending.error ?? "", /\$5\.00 went back to your balance, and the other \$7\.00 is on its way/)
  assert.ok(r.pending.settleTx, "its record onchain: the settlement that says it's owed")
  assert.equal(r.owed, 7_000_000n, "recorded on the Checkout account")
  assert.equal(r.short.refund?.paidTx, undefined, "not paid while the Pay Wallet is short")
  assert.equal(r.bobs.status, "delivered")
  assert.deepEqual(w.advances(), [7 * USDC, 12 * USDC], "Bob's payment left the refund's money alone")
  assert.ok(r.paid.refund?.paidTx && r.paid.refund.paidAt)
  assert.match(r.paid.error ?? "", /The full amount went back to your balance/)
  assert.equal(r.account, undefined, "the Checkout account closed once nothing was owed")
  assert.equal(balanceOf(w), 500 * USDC)
  assert.deepEqual([w.float(), w.config().refunds_pending], [0n, 0n])
  assert.match(
    w.alerts.join("\n"),
    /A customer's refund is waiting: .*the Pay Wallet can't pay its \$7\.00 refund yet/
  )
  assert.match(
    w.alerts.join("\n"),
    /A waiting refund is paid: The customer's \$7\.00 refund is paid from the Pay Wallet\. .*Transaction: \w+\)/
  )
  assert.match(w.notices.join("\n"), /The \$7\.00 still owed for your Card 10 is back in your Luckout balance/)
})

test("an admin takes the float back to the owner's USDC account, never the refunds it owes", async () => {
  const w = world({ real: true, guest: true, price: 12 * USDC, float: 5 * USDC, deliveries: [["Failed"]] })
  const r = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    yield* w.buy()
    w.sw.give(w.sw.payWalletUsdc, 10n * BigInt(USDC))
    const purchases = yield* Purchases
    const tooMuch = yield* Effect.flip(purchases.withdrawFloat("boss", 4 * USDC))
    yield* purchases.withdrawFloat("boss", 3 * USDC)
    return tooMuch.message
  }))
  assert.equal(r, "The Pay Wallet holds $10.00: $7.00 is owed in refunds, so up to $3.00 can come back now")
  assert.equal(w.usdcOf(w.sw.owner.publicKey), 3_000_000n)
  assert.deepEqual([w.float(), w.config().refunds_pending], [7_000_000n, 7_000_000n], "the refund's money stays")
  assert.match(
    w.alerts.join("\n"),
    /Money out of the Pay Wallet: boss withdrew \$3\.00 of the Pay Wallet's float to the owner\. \(To: \w+; Transaction: \w+\)/
  )
})

test("the float goes to another wallet's USDC account, opened at our cost, once the owner has signed for it", async () => {
  const w = world({ real: true, guest: true, price: 12 * USDC, float: 5 * USDC })
  const elsewhere = PublicKey.unique()
  await w.run(Effect.gen(function*() {
    const purchases = yield* Purchases
    yield* purchases.withdrawFloat("boss", 2 * USDC, elsewhere.toBase58())
  }))
  assert.equal(w.usdcOf(elsewhere), 2_000_000n)
  assert.equal(w.usdcOf(w.sw.owner.publicKey), 0n, "not the owner's")
  assert.match(
    w.alerts.join("\n"),
    new RegExp(
      `boss withdrew \\$2\\.00 of the Pay Wallet's float to another wallet, which the owner signed for\\. \\(Wallet: ${elsewhere.toBase58()}; To: \\w+; Transaction: \\w+\\)`
    )
  )
})

test("a refund paid outside the server is found on its Checkout account and recorded, with its transaction", async () => {
  const w = world({ real: true, guest: true, price: 12 * USDC, float: 5 * USDC, deliveries: [["Failed"]] })
  const r = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    const placed = yield* w.buy()
    const co = yield* checkoutOf(placed.id)
    // The owner pays it from their own USDC.
    const p = w.sw.program
    const from = w.sw.tokenAccount(w.sw.owner.publicKey, 7n * BigInt(USDC))
    const onchain = w.checkout(co.address!)!
    const tx = w.sw.send(
      [
        p.instruction(
          "pay_refund",
          {
            payer: w.sw.owner.publicKey,
            config: p.config,
            customer: p.customer(w.alice.wallet.publicKey),
            checkout: new PublicKey(co.address!),
            from,
            vault: p.vault,
            checkout_payer: onchain.payer
          },
          { amount: 7n * BigInt(USDC) }
        )
      ],
      [w.sw.owner]
    )
    yield* promote
    return { tx, paid: yield* get(w.alice.id, placed.id) }
  }))
  assert.equal(r.paid.refund?.paidTx, r.tx)
  assert.equal(balanceOf(w), 500 * USDC)
  assert.equal(w.float(), 0n, "the Pay Wallet paid nothing")
})

test("a stuck card reclaimed after its money was advanced owes that part from the Pay Wallet, which pays it once it can", async () => {
  // Bitrefill never says where the card is, so it ends stuck; the customer reclaims it after 24 hours.
  const w = world({ real: true, guest: true, price: 12 * USDC, float: 5 * USDC, bitrefillDown: "delivery" })
  const r = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    const sql = yield* SqlClient.SqlClient
    const placed = yield* w.buy()
    yield* sql`UPDATE checkouts SET attempts = 99`
    yield* reconcilePass
    const stuck = yield* rowOf(placed.id)
    const co = yield* checkoutOf(placed.id)
    w.sw.warp(24 * 3600)
    const p = w.sw.program
    w.sw.send(
      [
        p.instruction(
          "reclaim",
          {
            wallet: w.alice.wallet.publicKey,
            config: p.config,
            customer: p.customer(w.alice.wallet.publicKey),
            checkout: new PublicKey(co.address!),
            checkout_payer: w.sw.feePayer.publicKey
          },
          { card: 0 }
        )
      ],
      [w.alice.wallet]
    )
    yield* Purchases.use((s) => s.settleClosed)
    const reclaimed = yield* get(w.alice.id, placed.id)
    w.sw.give(w.sw.payWalletUsdc, 7n * BigInt(USDC))
    yield* promote
    return { stuck: stuck.step, reclaimed, paid: yield* get(w.alice.id, placed.id) }
  }))
  assert.equal(r.stuck, "stuck")
  assert.equal(r.reclaimed.status, "failed")
  assert.deepEqual(r.reclaimed.refund, { amount: 7 * USDC })
  assert.match(
    r.reclaimed.error ?? "",
    /You reclaimed it after 24 hours\. \$5\.00 went back to your balance, and the other \$7\.00 is on its way/
  )
  assert.ok(r.paid.refund?.paidTx)
  assert.equal(balanceOf(w), 500 * USDC)
})

test("a waiting purchase can be cancelled, uncharged; one going through can't", async () => {
  const w = world({ real: true, guest: true, price: 12 * USDC, float: 0, repayCap: 0 })
  const r = await w.run(Effect.gen(function*() {
    const purchases = yield* Purchases
    yield* withEmail("alice@example.com", w.alice.id)
    yield* withEmail("bob@example.com", w.bob.id)
    const waiting = yield* w.buy()
    const cancelled = yield* purchases.cancel(w.alice.id, waiting.id)
    w.sw.give(w.sw.payWalletUsdc, 100n * BigInt(USDC))
    const going = yield* w.buy(undefined, w.bob.id)
    const refused = yield* purchases.cancel(w.bob.id, going.id).pipe(Effect.flip)
    const notYours = yield* purchases.cancel(w.bob.id, waiting.id).pipe(Effect.flip)
    return { cancelled, refused, notYours }
  }))
  assert.equal(r.cancelled.status, "rejected")
  assert.match(r.cancelled.error ?? "", /You cancelled it\. You weren't charged/)
  assert.match(r.refused.message, /already going through/)
  assert.equal(r.notYours._tag, "NotFound")
  assert.equal(w.calls.filter((c) => c === "admit").length, 1, "only bob's went through")
  assert.equal(balanceOf(w), 500 * USDC)
})

test("one account can have only one purchase waiting", async () => {
  const w = world({ real: true, guest: true, price: 12 * USDC, float: 0, repayCap: 0 })
  const e = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    yield* w.buy()
    return yield* w.buy().pipe(Effect.flip)
  }))
  assert.match(e.message, /already have a card on its way/)
})

test("while sales are closed, new purchases are refused and waiting ones keep their place", async () => {
  const w = world({ real: true, guest: true, price: 12 * USDC, float: 0, repayCap: 0 })
  const r = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    const waiting = yield* w.buy()
    w.setShop(new ShopStatus({ open: false, reason: "stopped" }))
    const refused = yield* w.buy(undefined, w.bob.id).pipe(Effect.flip)
    w.sw.give(w.sw.payWalletUsdc, 30n * BigInt(USDC))
    yield* promote
    const held = (yield* get(w.alice.id, waiting.id)).status
    w.setShop(new ShopStatus({ open: true }))
    yield* promote
    return { refused: refused.message, held, after: yield* settled(waiting.id) }
  }))
  assert.match(r.refused, /paused for a few minutes/)
  assert.equal(r.held, "waiting", "not admitted while closed")
  assert.equal(r.after, "settled")
})

test("each step gets its own retries: a backoff earned earlier never delays the next step", async () => {
  const w = world({ real: true, guest: true, price: 12 * USDC, float: 0, repayCap: 0, bitrefillDown: "delivery" })
  const r = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    const sql = yield* SqlClient.SqlClient
    const p = yield* w.buy()
    // Retries used up and an hour's backoff earned before it moves on.
    yield* sql`UPDATE checkouts SET attempts = 11, next_attempt_at = now() + interval '1 hour'`
    w.sw.give(w.sw.payWalletUsdc, 30n * BigInt(USDC))
    yield* promote
    yield* settled(p.id)
    return yield* rowOf(p.id)
  }))
  assert.equal(r.step, "delivery", "paused where Bitrefill didn't answer")
  assert.equal(r.attempts, 0, "with all its retries still ahead")
  assert.equal(r.due, true, "and no backoff carried over, so the code isn't held up")
})

test("a payment that fails moves nothing, its advance included: the charged checkout waits for the float, then a fresh invoice is paid once", async () => {
  // Another payment emptied the float between admission and this one, and the repay cap has no room to advance it.
  const w = world({
    real: true,
    guest: true,
    float: 10 * USDC,
    repayCap: 0,
    onOrder: (sw, n) => n === 1 && sw.give(sw.payWalletUsdc, -sw.tokens(sw.payWalletUsdc))
  })
  const r = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    const p = yield* w.buy()
    const co = yield* checkoutOf(p.id)
    const charged = balanceOf(w)
    w.sw.give(w.sw.payWalletUsdc, 20n * BigInt(USDC))
    yield* promote
    return { first: p.status, co, charged, after: yield* settled(p.id) }
  }))
  assert.equal(r.first, "waiting")
  assert.equal(r.co.step, "restock")
  assert.match(r.co.error ?? "", /^The payment failed, so nothing was paid/)
  assert.equal(r.charged, 490 * USDC, "charged once, at admission")
  assert.match(w.alerts.join(" "), /Paying Bitrefill failed: .*Error: Today's repay cap has no room for this advance\)/)
  assert.equal(r.after, "settled")
  assert.deepEqual(
    w.payees.map((x) => w.usdcOf(x)),
    [0n, 10_000_000n],
    "the first invoice was never paid; a fresh one was, once"
  )
  assert.equal(w.calls.filter((c) => c === "admit").length, 1)
  assert.equal(balanceOf(w), 490 * USDC)
})

test("a charged checkout the float never covers in time is refunded in full", async () => {
  const w = world({
    real: true,
    guest: true,
    float: 10 * USDC,
    repayCap: 0,
    onOrder: (sw) => sw.give(sw.payWalletUsdc, -sw.tokens(sw.payWalletUsdc))
  })
  const r = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    const sql = yield* SqlClient.SqlClient
    const p = yield* w.buy()
    yield* sql`UPDATE checkouts SET created_at = now() - interval '61 minutes'`
    yield* promote
    return { first: p.status, after: yield* settled(p.id) }
  }))
  assert.equal(r.first, "waiting")
  assert.equal(r.after, "failed")
  assert.deepEqual(w.settles(), [{ delivered: [], failed: [0] }])
  assert.equal(balanceOf(w), 500 * USDC)
})

test("if Bitrefill says our store credit is too low, the charged checkout waits, then is refunded in full", async () => {
  const w = world({ real: true, orders: ["NoCredit"] })
  const r = await w.run(Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const p = yield* w.buy()
    yield* sql`UPDATE checkouts SET created_at = now() - interval '61 minutes'`
    yield* promote
    return { waiting: p.status, after: yield* settled(p.id) }
  }))
  assert.equal(r.waiting, "waiting")
  assert.equal(r.after, "failed")
  assert.deepEqual(w.calls, ["admit", "order", "settle"], "charged once, ordered once, refunded")
  assert.equal(balanceOf(w), 500 * USDC)
})

test("a purchase that waited for money is admitted at today's price", async () => {
  const w = world({ price: 10 * USDC })
  const step = await w.run(Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    // Accepted 20 minutes ago at $9, when Bitrefill's price was lower; it's $10 now.
    const [row] = yield* sql<{ id: string }>`
      WITH co AS (INSERT INTO checkouts (account_id, step, created_at) VALUES (${w.alice.id}, 'waiting', now() - interval '20 minutes') RETURNING id)
      INSERT INTO purchases (checkout_id, account_id, idempotency_key, voucher_id, voucher_name, package_value, reference_price, max_debit, step, created_at)
      VALUES ((SELECT id FROM co), ${w.alice.id}, 'waited-key-1', 'test-card', 'Card', '10', 9000000, 11000000, 'waiting', now() - interval '20 minutes')
      RETURNING id`
    yield* promote
    return yield* settled(row!.id)
  }))
  assert.equal(step, "settled")
  assert.equal(
    w.admitted()[0]!.reference_price,
    10_000_000n,
    "admitted at the current price, within what they confirmed"
  )
  assert.equal(balanceOf(w), 490 * USDC)
})
