import { Effect, Fiber } from "effect"
import { SqlClient } from "effect/sql"
import assert from "node:assert/strict"
import { test } from "node:test"
import { Purchases } from "./Purchases.ts"
import { fakeBitrefillOAuth } from "./testing.ts"
import {
  USDC,
  world,
  balanceOf,
  rowOf,
  checkoutOf,
  settled,
  until,
  stepIs,
  reconcilePass,
  get,
  withEmail,
  boughtFor,
  otherPayment,
  connectAs,
  buyerOf
} from "./PurchasesTesting.ts"

// Purchases end to end, guest checkout, Connect Bitrefill and the reconciler. The world they run in: PurchasesTesting.ts.

// ---------- guest checkout and Connect Bitrefill ----------

test("a buy request stops waiting after its limit and answers pending; the card still arrives and Telegram says so", async () => {
  const w = world({ real: true, guest: true, deliveryDelay: 400, requestWait: 50 })
  const r = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    const p = yield* w.buy()
    const before = [...w.notices]
    yield* settled(p.id)
    yield* until(Effect.sync(() => w.notices.length > 0), "a notice")
    return { p, before, after: yield* get(w.alice.id, p.id) }
  }))
  assert.equal(r.p.status, "pending", "the request answered before the card arrived")
  assert.deepEqual(r.before, [])
  assert.equal(r.after.status, "delivered")
  assert.equal(w.notices.length, 1)
  assert.match(w.notices[0]!, /is ready/)
  // A card that arrives within the wait is answered in the request, with no extra message.
  const fast = world({ real: true, guest: true })
  const q = await fast.run(Effect.andThen(withEmail("alice@example.com", fast.alice.id), fast.buy()))
  assert.equal(q.status, "delivered")
  assert.deepEqual(fast.notices, [])
})

test("a guest card needs the customer's email first, and a malformed one is refused", async () => {
  const w = world({ real: true, guest: true })
  const r = await w.run(Effect.gen(function*() {
    const noEmail = yield* w.buy().pipe(Effect.flip)
    const bad = yield* withEmail("not an email", w.alice.id).pipe(Effect.flip)
    return { noEmail, bad }
  }))
  assert.match(r.noEmail.message, /Add the email for your cards first/)
  assert.match(r.bad.message, /doesn't look like an email/)
  assert.deepEqual(w.calls, [], "nothing signed or ordered")
})

test("Bitrefill's limits count per email, across accounts: the 16th card in a day is refused before anything is signed", async () => {
  const w = world({ real: true, guest: true })
  const r = await w.run(Effect.gen(function*() {
    yield* withEmail("shared@example.com", w.bob.id)
    yield* boughtFor(w.bob.id, 15)
    // Alice saves the same email: she is shown only her own cards' use of it, and still can't pass its limits.
    const shown = yield* withEmail("SHARED@example.com", w.alice.id)
    return { shown, e: yield* w.buy().pipe(Effect.flip) }
  }))
  assert.deepEqual(r.shown.used, { orders: 0, day: 0, month: 0 }, "none of bob's cards")
  assert.match(r.e.message, /15 cards a day per email; this one would go over it/)
  assert.doesNotMatch(r.e.message, /\b(has had|at most) \d/, "nor how many the email has had")
  assert.deepEqual(w.calls, [])
})

test("a guest invoice costing more than the admitted price is never paid: the customer is refunded in full", async () => {
  const w = world({ real: true, guest: true, invoiceAmount: 10_000_001 })
  const p = await w.run(Effect.andThen(withEmail("alice@example.com", w.alice.id), w.buy()))
  assert.equal(p.status, "failed")
  assert.equal(w.usdcOf(w.payees[0]!), 0n, "nothing paid")
  assert.deepEqual(w.calls, ["admit", "order:alice@example.com", "settle"])
  assert.equal(balanceOf(w), 500 * USDC)
})

test("a connected customer's card is ordered on their own Bitrefill account, with no email and none of the guest limits", async () => {
  const w = world({ real: true, guest: true })
  const r = await w.run(Effect.gen(function*() {
    // Their email has had a day's 15 guest cards, so as a guest the next would be refused.
    yield* withEmail("alice@example.com", w.alice.id)
    yield* boughtFor(w.alice.id, 15)
    const connected = yield* connectAs(w.alice.id)
    const seen = yield* Purchases.use((s) => s.checkoutEmail(w.alice.id))
    const p = yield* w.buy()
    return { connected, seen, p, row: yield* buyerOf(p.id) }
  }))
  assert.equal(r.connected, "finish")
  assert.deepEqual({ needed: r.seen.needed, bitrefill: r.seen.bitrefill }, { needed: false, bitrefill: true })
  assert.equal(r.p.status, "delivered")
  assert.deepEqual(
    w.calls,
    ["admit", "order:token:access-1", "pay", "delivery:secret-token", "settle"],
    "their token and no email; delivery still reads the invoice by its access token"
  )
  assert.deepEqual(r.row, { buyer: "account", email_key: null }, "not counted against the email's guest limits")
  assert.equal(w.usdcOf(w.payees[0]!), 10_000_000n, "paid once from the Pay Wallet, as any card")
})

test("our paying address's limits count every card the Pay Wallet paid, on customers' own Bitrefill accounts too", async () => {
  const w = world({ real: true, guest: true })
  const r = await w.run(Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    // $9,995 of cards bought today on someone's own Bitrefill account: no Checkout Email, but paid from the Pay Wallet.
    yield* sql`WITH co AS (INSERT INTO checkouts (account_id, step) VALUES ('test', 'done') RETURNING id)
               INSERT INTO purchases (checkout_id, account_id, idempotency_key, voucher_id, voucher_name, package_value, reference_price, step, buyer, invoice_id, ordered_at)
               VALUES ((SELECT id FROM co), ${w.bob.id}, 'big', 'amazon-us', 'Card', '10000', 9995000000, 'settled', 'account', 'inv-big', now())`
    yield* connectAs(w.alice.id)
    const connected = yield* w.buy().pipe(Effect.flip)
    yield* withEmail("bob@example.com", w.bob.id)
    const guest = yield* w.buy(undefined, w.bob.id).pipe(Effect.flip)
    return { connected, guest }
  }))
  assert.match(r.connected.message, /as many cards as Bitrefill allows us/)
  assert.match(r.guest.message, /as many cards as Bitrefill allows us/)
  assert.deepEqual(w.calls, [], "nothing signed or ordered")
  assert.match(
    w.alerts.at(-1) ?? "",
    /^Bitrefill's spending limit is reached: Our paying address hit Bitrefill's limit/
  )
})

test("a lapsed Bitrefill login falls back to a guest order with the Checkout Email, or with none fails and refunds in full", async () => {
  // The login from connecting ends within a minute, so the order renews it first, and Bitrefill refuses.
  const oauth = fakeBitrefillOAuth(60)
  const w = world({ real: true, guest: true, oauth })
  const r = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    yield* connectAs(w.alice.id)
    oauth.lapse()
    const p = yield* w.buy()
    return { p, row: yield* buyerOf(p.id), seen: yield* Purchases.use((s) => s.checkoutEmail(w.alice.id)) }
  }))
  assert.equal(r.p.status, "delivered")
  assert.deepEqual(w.calls, ["admit", "order:alice@example.com", "pay", "delivery:secret-token", "settle"])
  assert.equal(r.row.buyer, "guest")
  assert.ok(r.row.email_key, "counted against the email's guest limits")
  assert.deepEqual(
    { needed: r.seen.needed, bitrefill: r.seen.bitrefill },
    { needed: true, bitrefill: false },
    "the lapsed login is forgotten"
  )

  const lapsing = fakeBitrefillOAuth(60)
  const bare = world({ real: true, guest: true, oauth: lapsing })
  const p = await bare.run(Effect.gen(function*() {
    yield* connectAs(bare.alice.id)
    lapsing.lapse()
    return yield* bare.buy()
  }))
  assert.equal(p.status, "failed")
  assert.match(
    p.error ?? "",
    /Your Bitrefill login expired\. Connect again or add an email in Settings\. The full amount went back/
  )
  assert.deepEqual(bare.calls, ["admit", "settle"], "nothing ordered or paid")
  assert.equal(balanceOf(bare), 500 * USDC)
})

test("two purchases at once renew a login only once, and are admitted one after the other under their own Checkout numbers", async () => {
  const oauth = fakeBitrefillOAuth(60)
  const w = world({ real: true, guest: true, oauth })
  const ps = await w.run(
    Effect.andThen(connectAs(w.alice.id), Effect.all([w.buy(), w.buy()], { concurrency: "unbounded" }))
  )
  assert.deepEqual(ps.map((p) => p.status), ["delivered", "delivered"])
  assert.equal(oauth.grants("refresh_token").length, 1)
  assert.deepEqual(w.calls.filter((c) => c.startsWith("order:")), ["order:token:access-2", "order:token:access-2"])
  assert.equal(w.customer().checkouts, 2n)
  assert.equal(balanceOf(w), 480 * USDC)
})

test("a login Bitrefill stops taking (401) is renewed once and the card ordered again; its limit reads as the account's", async () => {
  const w = world({ real: true, guest: true, orders: ["Refused"] })
  const p = await w.run(Effect.andThen(connectAs(w.alice.id), w.buy()))
  assert.equal(p.status, "delivered")
  assert.deepEqual(w.calls.filter((c) => c.startsWith("order:")), ["order:token:access-1", "order:token:access-2"])

  const limited = world({
    real: true,
    guest: true,
    orders: ["Refused"],
    refusal: "Purchase limit reached (INVALID_INPUT)"
  })
  const refused = await limited.run(Effect.andThen(connectAs(limited.alice.id), limited.buy()))
  assert.equal(refused.status, "failed")
  assert.match(refused.error ?? "", /^Your Bitrefill account's limit was reached/)
})

// ---------- the reconciler and Pay Wallet payments ----------

test("the reconciler coming by a purchase that is still running never starts a second run", async () => {
  const w = world({ real: true, guest: true, deliveryDelay: 400 })
  const r = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    const buying = yield* Effect.forkChild(w.buy())
    yield* stepIs("delivery")
    yield* reconcilePass
    yield* reconcilePass
    const p = yield* Fiber.join(buying)
    return yield* settled(p.id)
  }))
  assert.equal(r, "settled")
  assert.equal(w.calls.filter((c) => c.startsWith("delivery:")).length, 1, "one run asked Bitrefill for the card")
  assert.equal(w.calls.filter((c) => c === "settle").length, 1)
})

test("two reconciler passes during a slow payment never pay the invoice twice", async () => {
  const w = world({ real: true, guest: true })
  w.delays.set("pay", 400)
  const r = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    const buying = yield* Effect.forkChild(w.buy())
    yield* stepIs("pay")
    yield* reconcilePass
    yield* reconcilePass
    const p = yield* Fiber.join(buying)
    return yield* settled(p.id)
  }))
  assert.equal(r, "settled")
  assert.equal(w.calls.filter((c) => c === "pay").length, 1)
  assert.equal(w.usdcOf(w.payees[0]!), 10_000_000n, "paid once")
})

test("a payment is never saved over one another run already saved: the saved one is sent instead", async () => {
  const w = world({ real: true, guest: true })
  w.delays.set("pay", 300)
  const r = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    const sql = yield* SqlClient.SqlClient
    const buying = yield* Effect.forkChild(w.buy())
    yield* stepIs("pay")
    // Another run's payment lands in the row while this one is still signing its own.
    const other = otherPayment(w, w.payees[0]!, 10_000_000n)
    yield* sql`UPDATE checkouts SET pay_tx = ${JSON.stringify(other)}::jsonb`
    const p = yield* Fiber.join(buying)
    const during = {
      status: p.status,
      sent: w.calls.includes("pay"),
      saved: (yield* checkoutOf(p.id)).pay_tx?.signature === other.signature
    }
    yield* reconcilePass
    return {
      during,
      after: yield* settled(p.id),
      saved: (yield* checkoutOf(p.id)).pay_tx?.signature === other.signature
    }
  }))
  assert.deepEqual(
    r.during,
    { status: "pending", sent: false, saved: true },
    "its own payment was neither saved nor sent"
  )
  assert.equal(r.after, "settled")
  assert.ok(r.saved)
  assert.equal(w.calls.filter((c) => c === "pay").length, 1, "the saved payment was sent, once")
  assert.equal(w.usdcOf(w.payees[0]!), 10_000_000n)
})

test("a payment signed after its invoice neared expiry is neither saved nor sent: a fresh invoice is paid once", async () => {
  const w = world({ real: true, guest: true })
  w.delays.set("pay", 300)
  const r = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    const sql = yield* SqlClient.SqlClient
    const buying = yield* Effect.forkChild(w.buy())
    yield* stepIs("pay")
    // The invoice passes 50 minutes while the payment is still being signed.
    yield* sql`UPDATE checkouts SET invoice_at = now() - interval '51 minutes'`
    const p = yield* Fiber.join(buying)
    const during = {
      status: p.status,
      sent: w.calls.includes("pay"),
      step: (yield* rowOf(p.id)).step,
      saved: (yield* checkoutOf(p.id)).pay_tx !== null
    }
    yield* reconcilePass
    return { during, after: yield* settled(p.id) }
  }))
  assert.deepEqual(
    r.during,
    { status: "pending", sent: false, step: "pay", saved: false },
    "the late payment was neither saved nor sent"
  )
  assert.equal(r.after, "settled")
  assert.deepEqual(w.payees.map((x) => w.usdcOf(x)), [0n, 10_000_000n], "a fresh invoice was asked for, and paid once")
})

test("a saved payment that never landed is signed again while its invoice is fresh; past 50 minutes a fresh invoice is paid instead", async () => {
  const w = world({ real: true, guest: true })
  const r = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    w.faults.set("pay", "crash")
    const p = yield* w.buy()
    const lost = (yield* checkoutOf(p.id)).pay_tx!
    w.sw.expire()
    yield* reconcilePass
    return { first: p.status, lost, after: yield* settled(p.id), paid: (yield* checkoutOf(p.id)).pay_tx! }
  }))
  assert.equal(r.first, "pending")
  assert.equal(r.after, "settled")
  assert.notEqual(r.paid.signature, r.lost.signature, "signed again")
  assert.equal(w.calls.filter((c) => c === "pay").length, 1, "the lost one never reached the chain")
  assert.deepEqual(w.payees.map((x) => w.usdcOf(x)), [10_000_000n], "one invoice, paid once")

  const late = world({ real: true, guest: true })
  const after = await late.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", late.alice.id)
    const sql = yield* SqlClient.SqlClient
    late.faults.set("pay", "crash")
    const p = yield* late.buy()
    late.sw.expire()
    yield* sql`UPDATE checkouts SET invoice_at = now() - interval '51 minutes'`
    yield* reconcilePass
    return yield* settled(p.id)
  }))
  assert.equal(after, "settled")
  assert.deepEqual(
    late.payees.map((x) => late.usdcOf(x)),
    [0n, 10_000_000n],
    "the old invoice is let go; a fresh one is paid once"
  )
})

test("a charged purchase that can't be paid for in time is refunded in full, with no new invoice", async () => {
  const w = world({ real: true, guest: true })
  w.faults.set("pay", "down")
  const r = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    const sql = yield* SqlClient.SqlClient
    const p = yield* w.buy()
    const before = (yield* rowOf(p.id)).step
    // Never signed: its invoice goes stale, and the purchase is now 23.5 hours old (Reclaim opens at 24).
    yield* sql`UPDATE checkouts SET invoice_at = now() - interval '41 minutes', created_at = now() - interval '1410 minutes'`
    yield* reconcilePass
    return { before, after: yield* settled(p.id) }
  }))
  assert.equal(r.before, "pay")
  assert.equal(r.after, "failed")
  assert.ok(!w.calls.includes("pay"), "nothing was ever paid")
  assert.equal(w.calls.filter((c) => c.startsWith("order:")).length, 1, "no second invoice")
  assert.ok(w.calls.includes("settle"))
  assert.match(w.alerts.join(" "), /in time/)
  assert.equal(balanceOf(w), 500 * USDC)
})

test("after three admissions the program refused, the account waits before the operator signs another", async () => {
  const w = world()
  const e = await w.run(Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const refused = JSON.stringify({ signature: "refused", bytes: "", lastValidBlockHeight: 0 })
    for (let i = 0; i < 3; i++) {
      yield* sql`INSERT INTO checkouts (account_id, step, admit_tx) VALUES (${w.alice.id}, 'rejected', ${refused}::jsonb)`
    }
    return yield* w.buy().pipe(Effect.flip)
  }))
  assert.match(e.message, /just refused/)
  assert.deepEqual(w.calls, [], "the fourth was never signed")
})

test("an account with no money, or one that keeps asking for cards we can't find, stops spending price lookups", async () => {
  const empty = world({ balance: null })
  await empty.run(empty.buy().pipe(Effect.flip))
  assert.equal(empty.lookups(), 0, "no balance: refused before the lookup")
  const w = world({ noCard: true })
  const e = await w.run(Effect.gen(function*() {
    for (let i = 0; i < 3; i++) yield* w.buy().pipe(Effect.flip)
    return yield* w.buy().pipe(Effect.flip)
  }))
  assert.match(e.message, /couldn't find several cards/)
  assert.equal(w.lookups(), 3, "the fourth asked Bitrefill nothing")
})

test("a guest order Bitrefill never took is refunded in full once the retries run out; a paid one still stops for a human", async () => {
  const w = world({ real: true, guest: true, bitrefillDown: "order" })
  const r = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    const sql = yield* SqlClient.SqlClient
    const p = yield* w.buy()
    const before = (yield* rowOf(p.id)).step
    // Twelve tries later Bitrefill still hasn't taken the order.
    yield* sql`UPDATE checkouts SET attempts = 12`
    yield* reconcilePass
    return { before, after: yield* settled(p.id) }
  }))
  assert.equal(r.before, "ordering")
  assert.equal(r.after, "failed")
  assert.deepEqual(w.payees, [], "nothing was ever paid")
  assert.ok(w.calls.includes("settle"), "refunded through the program")
  assert.equal(balanceOf(w), 500 * USDC)
  assert.match(
    w.alerts.join(" "),
    /A card couldn't be ordered: Bitrefill wouldn't take the order in 12 attempts\. Nothing was paid/
  )
  assert.match(w.notices.join(" "), /full amount is back/)

  // Paid, and the card never arrives: that outcome isn't ours to guess.
  const paid = world({ real: true, guest: true, bitrefillDown: "delivery" })
  const after = await paid.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", paid.alice.id)
    const sql = yield* SqlClient.SqlClient
    const p = yield* paid.buy()
    yield* sql`UPDATE checkouts SET attempts = 12`
    yield* reconcilePass
    const [card] = yield* sql<{ error: string }>`SELECT error FROM purchases WHERE id = ${p.id}`
    return { step: yield* settled(p.id), error: card!.error }
  }))
  assert.equal(after.step, "stuck")
  assert.equal(paid.usdcOf(paid.payees[0]!), 10_000_000n)
  assert.ok(!paid.calls.includes("settle"), "never refunded while Bitrefill may still deliver")
  // Both say why: the last try's failure.
  assert.match(after.error, /^Gave up after 12 attempts at delivery: invoice \S+ is still pending$/)
  assert.match(
    paid.alerts.join(" "),
    /A purchase is stuck: The server gave up after 12 tries at waiting for Bitrefill's delivery.*Error: invoice \S+ is still pending\)/
  )
})

test("a busy minute at Bitrefill isn't counted against the account as cards it couldn't find", async () => {
  const w = world({ pricesBusy: true })
  const e = await w.run(Effect.gen(function*() {
    for (let i = 0; i < 3; i++) yield* w.buy().pipe(Effect.flip)
    return yield* w.buy().pipe(Effect.flip)
  }))
  assert.match(e.message, /Prices are busy/)
})
