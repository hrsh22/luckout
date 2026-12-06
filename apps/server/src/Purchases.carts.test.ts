import { Effect, Exit } from "effect"
import { SqlClient } from "effect/sql"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { type InvoiceFacts } from "./Bitrefill.ts"
import { GAVE_UP_AT, guestLimitRefusal, Purchases, retryPurchase } from "./Purchases.ts"
import {
  USDC,
  world,
  balanceOf,
  keys,
  rowOf,
  checkoutOf,
  settled,
  until,
  reconcilePass,
  promote,
  get,
  withEmail,
  boughtFor
} from "./PurchasesTesting.ts"

// Purchases end to end, the purchase list and carts. The world they run in: PurchasesTesting.ts.

// ---------- the purchase list ----------

test("the purchase list pages newest first, every purchase exactly once, and only the caller's own", async () => {
  const w = world()
  await w.run(Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    // Saved straight to the table, at whole minutes, so two can share one instant.
    const add = (who: string, minutesAgo: number) =>
      sql<{ id: string }>`
        WITH co AS (INSERT INTO checkouts (account_id, step) VALUES ('test', 'done') RETURNING id) INSERT INTO purchases (checkout_id, account_id, idempotency_key, voucher_id, voucher_name, package_value, requested_mode, reference_price, max_debit, step, created_at)
        VALUES ((SELECT id FROM co), ${who}, ${crypto.randomUUID()}, 'amazon-us', 'Card', '10', '"normal"', 10000000, 10000000, 'failed',
                date_trunc('minute', now()) - make_interval(mins => ${minutesAgo}))
        RETURNING id`.pipe(Effect.map((r) => r[0]!.id))
    const mine = [
      yield* add("alice.test", 1),
      yield* add("alice.test", 2),
      yield* add("alice.test", 2),
      yield* add("alice.test", 3),
      yield* add("alice.test", 4)
    ]
    const bobs = yield* add("bob.test", 0)
    const p = yield* Purchases
    const seen: Array<string> = []
    let before: string | undefined
    for (let i = 0; i < 5; i++) {
      const page = yield* p.list("alice.test", { limit: 2, before })
      assert.ok(page.items.length <= 2)
      seen.push(...page.items.map((x) => x.id))
      before = page.next
      if (!before) break
    }
    assert.equal(seen.length, 5, "three pages of two, two and one")
    assert.deepEqual([...seen].sort(), [...mine].sort(), "each of alice's once, none of bob's")
    assert.equal(seen[0], mine[0], "newest first")
    assert.equal(seen[4], mine[4], "oldest last")
    // Someone else's purchase is no cursor into alice's list.
    assert.deepEqual((yield* p.list("alice.test", { before: bobs })).items, [])
    // Without a limit, a page holds up to 100 and says nothing follows.
    const all = yield* p.list("alice.test")
    assert.equal(all.items.length, 5)
    assert.equal(all.next, undefined)
  }))
})

test("the Activity lists charged cards, cashback, deposits and withdrawals newest first, each once across pages, only the caller's own", async () => {
  const w = world()
  const r = await w.run(Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const card = (
      who: string,
      step: string,
      minutesAgo: number,
      extra: { charged?: boolean; cashback?: number; changedAgo?: number } = {}
    ) =>
      sql<{ id: string }>`
        WITH co AS (INSERT INTO checkouts (account_id, step) VALUES ('test', 'done') RETURNING id) INSERT INTO purchases (checkout_id, account_id, idempotency_key, voucher_id, voucher_name, package_value, requested_mode, reference_price, max_debit, step, contract_purchase_id, draw, created_at, updated_at)
        VALUES ((SELECT id FROM co), ${who}, ${crypto.randomUUID()}, 'amazon-us', 'Card', '10', '"normal"', 10000000, 10000000, ${step}, ${
          extra.charged === false ? null : 0
        },
                ${
                  extra.cashback === undefined
                    ? null
                    : JSON.stringify({
                      game_version: 1,
                      final_price: 10000000 - extra.cashback,
                      cashback: extra.cashback
                    })
                }::jsonb,
                date_trunc('minute', now()) - make_interval(mins => ${minutesAgo}), date_trunc('minute', now()) - make_interval(mins => ${
                  extra.changedAgo ?? minutesAgo
                }))
        RETURNING id`.pipe(Effect.map((r) => r[0]!.id))
    const move = (
      who: string,
      kind: string,
      minutesAgo: number,
      amount: number
    ) => sql`INSERT INTO balance_moves (signature, account_id, kind, amount, fee, to_address, at)
          VALUES (${crypto.randomUUID()}, ${who}, ${kind}, ${amount}, ${kind === "withdrawal" ? 230000 : 0}, ${
            kind === "withdrawal" ? "friend" : null
          },
                  date_trunc('minute', now()) - make_interval(mins => ${minutesAgo}))`
    yield* move("alice.test", "deposit", 10, 25_000_000)
    const lucky = yield* card("alice.test", "settled", 8, { cashback: 2_000_000, changedAgo: 7 })
    const failed = yield* card("alice.test", "failed", 6)
    yield* card("alice.test", "rejected", 5, { charged: false })
    yield* move("alice.test", "withdrawal", 4, 5_000_000)
    // Two at one instant: both listed, in a fixed order.
    const plain = yield* card("alice.test", "settled", 2)
    yield* move("alice.test", "deposit", 2, 1_000_000)
    yield* card("bob.test", "settled", 0)
    yield* move("bob.test", "deposit", 0, 9_000_000)
    const p = yield* Purchases
    const seen: Array<string> = []
    let before: string | undefined
    for (let i = 0; i < 6; i++) {
      const page = yield* p.activity("alice.test", { limit: 2, before })
      assert.ok(page.items.length <= 2)
      seen.push(...page.items.map((x) => `${x.kind} ${"purchase" in x ? x.purchase.id : x.amount}`))
      before = page.next
      if (!before) break
    }
    const all = yield* p.activity("alice.test")
    return { seen, all, lucky, failed, plain }
  }))
  assert.deepEqual(r.seen, [
    "deposit 1000000",
    `card ${r.plain}`,
    "withdrawal 5000000",
    `card ${r.failed}`,
    `cashback ${r.lucky}`,
    `card ${r.lucky}`,
    "deposit 25000000"
  ], "newest first, the cashback when its Draw paid, nothing uncharged, nothing of bob's, each once")
  assert.equal(r.all.items.length, 7)
  assert.equal(r.all.next, undefined)
  const withdrawal = r.all.items.find((x) => x.kind === "withdrawal")
  assert.deepEqual(withdrawal && { fee: withdrawal.fee, to: withdrawal.to }, { fee: 230000, to: "friend" })
})

test("the Activity is seen up to a time that never moves back, nor past now, in the Wallet and in Purchases apart", async () => {
  const w = world()
  const r = await w.run(Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* sql`INSERT INTO known_accounts (account_id) VALUES ('alice.test')`
    const p = yield* Purchases
    const first = yield* p.activity("alice.test")
    yield* p.activitySeen("alice.test", first.asOf)
    const marked = (yield* p.activity("alice.test")).seenAt
    yield* p.activitySeen("alice.test", "2020-01-01T00:00:00Z")
    const back = (yield* p.activity("alice.test")).seenAt
    yield* p.activitySeen("alice.test", "2999-01-01T00:00:00.000Z")
    const ahead = yield* p.activity("alice.test")
    // Purchases has its own: marking it leaves the Wallet's where it was.
    yield* p.activitySeen("alice.test", first.asOf, "purchases")
    const both = yield* p.activity("alice.test")
    return { first, marked, back, ahead, both }
  }))
  assert.equal(r.first.seenAt, undefined, "never seen yet")
  assert.equal(r.marked, r.first.asOf)
  assert.equal(r.back, r.first.asOf, "an older time doesn't move it back")
  assert.ok(Date.parse(r.ahead.seenAt!) <= Date.parse(r.ahead.asOf), "a later one stops at now")
  assert.equal(r.ahead.purchasesSeenAt, undefined, "the Wallet's doesn't mark Purchases")
  assert.equal(r.both.purchasesSeenAt, r.first.asOf)
  assert.equal(r.both.seenAt, r.ahead.seenAt, "nor Purchases' the Wallet")
})

test("a customer marks their own delivered card used, again changes nothing, and unused clears it; the list carries it", async () => {
  const w = world()
  const r = await w.run(Effect.gen(function*() {
    const p = yield* Purchases
    const me = w.alice.id
    const card = yield* w.buy()
    const other = yield* w.buy()
    const used = yield* p.setUsed(me, card.id, true)
    yield* Effect.sleep("20 millis")
    const again = yield* p.setUsed(me, card.id, true)
    const listed = (yield* p.list(me)).items
    const got = yield* p.get(me, card.id)
    const cleared = yield* p.setUsed(me, card.id, false)
    const clearedAgain = yield* p.setUsed(me, card.id, false)
    return { card, other, used, again, listed, got, cleared, clearedAgain, after: (yield* p.list(me)).items }
  }))
  assert.equal(r.card.usedAt, undefined, "a new card is unused")
  assert.ok(r.used.usedAt && Date.parse(r.used.usedAt) > 0)
  assert.equal(r.again.usedAt, r.used.usedAt, "marking it again keeps when it was first marked")
  assert.equal(r.got.usedAt, r.used.usedAt)
  assert.deepEqual(
    r.listed.map((x) => [x.id, x.usedAt]),
    [[r.other.id, undefined], [r.card.id, r.used.usedAt]],
    "only that card, in the list too"
  )
  assert.equal(r.cleared.usedAt, undefined)
  assert.equal(r.clearedAgain.usedAt, undefined)
  assert.ok(r.after.every((x) => x.usedAt === undefined))
  assert.equal(r.cleared.status, "delivered", "only a note: the card is as it was")
  assert.equal(r.cleared.redemption?.code, "ABC-123")
  assert.deepEqual(
    w.calls,
    ["admit", "order", "settle", "admit", "order", "settle"],
    "nothing is sent to the chain or Bitrefill"
  )
})

test("only the customer's own card, and only once delivered, can be marked used", async () => {
  const w = world({ real: true, guest: true, price: 12 * USDC, float: 0, repayCap: 0 })
  const r = await w.run(Effect.gen(function*() {
    const p = yield* Purchases
    const me = w.alice.id
    yield* withEmail("alice@example.com", me)
    yield* withEmail("bob@example.com", w.bob.id)
    const waiting = yield* w.buy()
    const notDelivered = yield* p.setUsed(me, waiting.id, true).pipe(Effect.flip)
    const cancelled = yield* p.cancel(me, waiting.id)
    const notBought = yield* p.setUsed(me, cancelled.id, true).pipe(Effect.flip)
    // Only now the float: the promote loop must not take the waiting card first.
    w.sw.give(w.sw.payWalletUsdc, 100n * BigInt(USDC))
    const delivered = yield* w.buy(undefined, w.bob.id)
    const notYours = yield* p.setUsed(me, delivered.id, true).pipe(Effect.flip)
    const unknown = yield* p.setUsed(me, crypto.randomUUID(), true).pipe(Effect.flip)
    // Whoever asks (the HTTP API, the Agent), an id that isn't a UUID is just as unknown.
    const notAnId = yield* Effect.all([
      Effect.flip(p.get(me, "p1")),
      Effect.flip(p.cancel(me, "p1")),
      Effect.flip(p.setUsed(me, "p1", true))
    ])
    const sql = yield* SqlClient.SqlClient
    const marked = yield* sql<{ n: number }>`SELECT count(*)::int AS n FROM purchases WHERE used_at IS NOT NULL`
    return {
      delivered,
      notYours,
      notDelivered,
      unknown,
      notAnId,
      notBought,
      marked: marked[0]!.n,
      bobs: yield* p.get(w.bob.id, delivered.id)
    }
  }))
  assert.equal(r.delivered.status, "delivered")
  assert.equal(r.notYours._tag, "NotFound", "someone else's card is no different from one that doesn't exist")
  assert.equal(r.unknown._tag, "NotFound")
  assert.deepEqual(r.notAnId.map((e) => e._tag), ["NotFound", "NotFound", "NotFound"])
  assert.match(r.notDelivered.message, /Only a delivered card/)
  assert.match(r.notBought.message, /Only a delivered card/)
  assert.equal(r.marked, 0, "nothing was marked")
  assert.equal(r.bobs.usedAt, undefined)
})

test("a cart's cards are marked one at a time: the order view shows just that one used", async () => {
  const w = world()
  const r = await w.run(Effect.gen(function*() {
    const p = yield* Purchases
    const placed = yield* w.cart(keys(3))
    yield* p.setUsed(w.alice.id, placed[1]!.id, true)
    const order = (yield* p.list(w.alice.id)).items.filter((x) => x.checkoutId === placed[0]!.checkoutId)
    return { placed, order }
  }))
  assert.equal(r.order.length, 3)
  assert.deepEqual(r.order.filter((x) => x.usedAt).map((x) => x.id), [r.placed[1]!.id])
})

// ---------- carts ----------

test("a cart buys every card as its own purchase, admitted together in one Checkout, each delivered on its own", async () => {
  const w = world()
  const r = await w.run(Effect.gen(function*() {
    const asked = keys(3)
    const placed = yield* w.cart(asked)
    const steps = yield* Effect.forEach(placed, (p) => settled(p.id))
    const again = yield* w.cart(asked)
    return { placed, steps, again }
  }))
  assert.equal(r.placed.length, 3)
  assert.deepEqual(r.steps, ["settled", "settled", "settled"])
  assert.deepEqual(r.placed.map((p) => p.contractPurchaseId), [0, 1, 2], "each its own card in the Checkout")
  assert.deepEqual(w.calls, ["admit", "order", "settle"])
  assert.equal(w.admitted().length, 3)
  assert.deepEqual(
    r.again.map((p) => p.id),
    r.placed.map((p) => p.id),
    "a retry with the same keys returns the same purchases, in order"
  )
  assert.deepEqual(w.calls, ["admit", "order", "settle"], "and buys nothing again")
})

test("a cart is checked as a whole before anything is signed: all its cards or none", async () => {
  const poor = world({ balance: 25 * USDC })
  const e = await poor.run(poor.cart(keys(3)).pipe(Effect.flip))
  assert.match(e.message, /Insufficient balance/)
  const capped = world({ limits: { perPurchase: 200 * USDC, daily: 25 * USDC } })
  const d = await capped.run(capped.cart(keys(3)).pipe(Effect.flip))
  assert.match(d.message, /daily spending limit/)
  const perCard = world({ limits: { perPurchase: 5 * USDC, daily: 1_000 * USDC } })
  const c = await perCard.run(perCard.cart(keys(2)).pipe(Effect.flip))
  assert.match(c.message, /^Card 10: Over the per-purchase spending limit/, "a cart says which card")
  const dup = world()
  const k = crypto.randomUUID()
  const twice = await dup.run(dup.cart([k, k]).pipe(Effect.flip))
  assert.match(twice.message, /its own key/)
  for (const x of [poor, capped, perCard, dup]) assert.deepEqual(x.calls, [], "nothing signed")
  const rows = await poor.run(
    Effect.flatMap(SqlClient.SqlClient, (sql) => sql<{ n: number }>`SELECT count(*)::int AS n FROM purchases`)
  )
  assert.equal(rows[0]!.n, 0, "nothing recorded")
})

test("a guest cart counts all its cards against the email's 15 a day", async () => {
  const w = world({ real: true, guest: true })
  const e = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    yield* boughtFor(w.alice.id, 12)
    return yield* w.cart(keys(4)).pipe(Effect.flip)
  }))
  assert.match(e.message, /15 cards a day per email; this cart would go over it\. Try fewer cards or wait a day\./)
  assert.deepEqual(w.calls, [])
})

test("a cart the float and the repay cap can't cover waits whole, uncharged, then goes as one order and one payment", async () => {
  const w = world({ real: true, guest: true, float: 25 * USDC, repayCap: 0 })
  const r = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    const placed = yield* w.cart(keys(3))
    w.sw.give(w.sw.payWalletUsdc, 100n * BigInt(USDC))
    yield* promote
    return { placed, steps: yield* Effect.forEach(placed, (p) => settled(p.id)) }
  }))
  assert.deepEqual(r.placed.map((p) => p.status), ["waiting", "waiting", "waiting"])
  assert.deepEqual(r.steps, ["settled", "settled", "settled"])
  assert.deepEqual(w.ordered, [3], "one Bitrefill order for the whole cart")
  assert.equal(w.usdcOf(w.payees[0]!), 30_000_000n, "one payment for all of it")
})

test("each card of a cart gets its own code, and a card Bitrefill fails is refunded without holding the others", async () => {
  const w = world({ real: true, guest: true, deliveries: [["Delivered", "Failed", "Delivered"]] })
  const r = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    const placed = yield* w.cart(keys(3))
    return yield* Effect.forEach(placed, (p) => get(w.alice.id, p.id))
  }))
  assert.deepEqual(r.map((p) => p.status), ["delivered", "failed", "delivered"])
  assert.deepEqual(
    r.map((p) => p.redemption?.code),
    ["ABC-123", undefined, "ABC-125"],
    "each card its own order's code"
  )
  assert.deepEqual(w.settles(), [{ delivered: [0, 2], failed: [1] }])
  assert.equal(balanceOf(w), 480 * USDC, "the failed card's money is back")
  assert.ok(
    w.alerts.some((a) => /^Bitrefill didn't deliver a card: .*Our payment: \w+; Cards: purchase \S+ \(/.test(a)),
    "we paid for it: ask Bitrefill for the money back"
  )
})

test("a card still on its way doesn't hold the others: they're settled now, it is later", async () => {
  // Still pending when it's asked about again: the run pauses there, the others settled.
  const w = world({
    real: true,
    guest: true,
    deliveries: [["Delivered", "Pending", "Delivered"], ["Delivered", "Pending", "Delivered"]]
  })
  const r = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    const placed = yield* w.cart(keys(3))
    const first = yield* Effect.forEach(placed, (p) => settled(p.id))
    // The reconciler comes by again; this time the slow card is there.
    yield* reconcilePass
    return { first, then: yield* Effect.forEach(placed, (p) => settled(p.id)) }
  }))
  assert.deepEqual(r.first, ["settled", "delivery", "settled"])
  assert.deepEqual(r.then, ["settled", "settled", "settled"])
  assert.deepEqual(w.settles(), [{ delivered: [0, 2], failed: [] }, { delivered: [1], failed: [] }])
})

test("identical cards delivered in different rounds each get their own order's code", async () => {
  // Bitrefill lists an order for each copy of the same card; the first copy arrives at once, the second a round later.
  const w = world({ real: true, guest: true, deliveries: [["Delivered", "Pending"], ["Delivered", "Pending"]] })
  const r = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    const placed = yield* w.cart(keys(2))
    const first = yield* Effect.forEach(placed, (p) => settled(p.id))
    yield* reconcilePass
    return { first, cards: yield* Effect.forEach(placed, (p) => get(w.alice.id, p.id)) }
  }))
  assert.deepEqual(r.first, ["settled", "delivery"], "the second copy is still on its way after the first round")
  assert.deepEqual(
    r.cards.map((p) => p.redemption?.code),
    ["ABC-123", "ABC-124"],
    "the second copy gets the second order's code, never the first's again"
  )
  assert.deepEqual(w.settles(), [{ delivered: [0], failed: [] }, { delivered: [1], failed: [] }])
})

test("two carts at once can't both pass an email's guest limits or an account's open cards", async () => {
  // Two accounts with the same Checkout Email: 10 cards each would make 20 for the email today.
  const guest = world({ real: true, guest: true })
  const g = await guest.run(Effect.gen(function*() {
    yield* withEmail("shared@example.com", guest.bob.id)
    yield* withEmail("shared@example.com", guest.alice.id)
    return yield* Effect.all([Effect.exit(guest.cart(keys(10))), Effect.exit(guest.cart(keys(10), guest.bob.id))], {
      concurrency: "unbounded"
    })
  }))
  assert.equal(g.filter(Exit.isSuccess).length, 1, "only one cart goes through")
  assert.match(JSON.stringify(g.find(Exit.isFailure)), /15 cards a day per email/)
  assert.equal(guest.calls.filter((c) => c === "admit").length, 1, "the other is refused before anything is signed")

  // One account, two carts of 10 at once: 20 unfinished cards, more than a full cart.
  const one = world({ deliveryDelay: 300 })
  const o = await one.run(
    Effect.all([Effect.exit(one.cart(keys(10))), Effect.exit(one.cart(keys(10)))], { concurrency: "unbounded" })
  )
  assert.equal(o.filter(Exit.isSuccess).length, 1)
  assert.match(JSON.stringify(o.find(Exit.isFailure)), /still in progress/)
})

test("a card counts against its email's day from when it was ordered, not when it was placed", async () => {
  // Fifteen cards placed 25 hours ago that waited for the float and were ordered an hour ago: Bitrefill counts them today.
  const w = world({ real: true, guest: true })
  const e = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    yield* boughtFor(w.alice.id, 15, { created: "now() - interval '25 hours'", ordered: "now() - interval '1 hour'" })
    return yield* w.buy().pipe(Effect.flip)
  }))
  assert.match(e.message, /15 cards a day per email; this one would go over it/)
  assert.deepEqual(w.calls, [])
})

test("a checkout whose cards were partly bought already is refused, and nothing more is bought", async () => {
  const w = world()
  const k = crypto.randomUUID()
  const e = await w.run(Effect.gen(function*() {
    yield* w.cart([k])
    return yield* w.cart([k, crypto.randomUUID()]).pipe(Effect.flip)
  }))
  assert.match(e.message, /already sent in an earlier checkout/)
  assert.equal(w.calls.filter((c) => c === "admit").length, 1)
})

test("a notice Telegram didn't take is sent again on the next pass, and only once", async () => {
  const w = world({ real: true, guest: true, deliveryDelay: 400, requestWait: 50, telegramDown: 1 })
  await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    yield* w.buy()
    const sql = yield* SqlClient.SqlClient
    yield* until(
      Effect.map(sql<{ retell: boolean }>`SELECT retell FROM checkouts`, ([c]) => c!.retell),
      "Telegram didn't take it"
    )
    yield* reconcilePass
    yield* reconcilePass
  }))
  assert.equal(w.notices.length, 2, "tried once, then sent once more")
  assert.match(w.notices[1]!, /is ready/)
})

test("a checkout is ordered with the Checkout Email it was placed under, even if that changed while it waited", async () => {
  const w = world({ real: true, guest: true, price: 12 * USDC, float: 5 * USDC, repayCap: 0 })
  const r = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    const p = yield* w.buy()
    yield* withEmail("later@example.com", w.alice.id)
    const sql = yield* SqlClient.SqlClient
    const [stored] = yield* sql<{ email: string | null }>`SELECT email FROM checkouts`
    w.sw.give(w.sw.payWalletUsdc, 100n * BigInt(USDC))
    yield* promote
    return { first: p.status, stored: stored!.email, after: yield* settled(p.id) }
  }))
  assert.equal(r.first, "waiting")
  assert.equal(r.after, "settled")
  assert.deepEqual(
    w.calls.filter((c) => c.startsWith("order:")),
    ["order:alice@example.com"],
    "the email the customer confirmed"
  )
  assert.ok(r.stored && !r.stored.includes("alice"), "kept on the checkout, sealed")
})

test("a card delivered with neither a code nor a link tells an admin, naming the purchase and none of its data", async () => {
  const w = world({ real: true, guest: true, deliveries: [["NoCode"]] })
  const p = await w.run(Effect.andThen(withEmail("alice@example.com", w.alice.id), w.buy()))
  assert.equal(p.status, "delivered")
  assert.equal(w.alerts.filter((a) => a.includes(p.id)).length, 1)
  assert.ok(!w.alerts.join(" ").includes("S3CRET"), "never the Redemption Data")
})

test("a checkout that gave up at settle goes back on Retry now, each card to where it was, and finishes", async () => {
  // The RPC doesn't take the settlement for six hours of retries: one card has its code, the other failed at Bitrefill.
  const w = world({ real: true, guest: true, deliveries: [["Delivered", "Failed"]] })
  w.faults.set("settle", "down")
  const r = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    const placed = yield* w.cart(keys(2))
    const sql = yield* SqlClient.SqlClient
    yield* sql`UPDATE checkouts SET attempts = 12`
    yield* reconcilePass
    const stuck = yield* sql<{ step: string; error: string }>`SELECT step, error FROM purchases ORDER BY position`
    const [checkout] = yield* sql<{ step: string }>`SELECT step FROM checkouts`
    // The RPC is back; the admin presses Retry now on either card.
    w.faults.delete("settle")
    const at = yield* retryPurchase(placed[1]!.id)
    yield* reconcilePass
    const after = yield* Effect.forEach(placed, (p) => settled(p.id))
    return {
      stuck,
      checkout: checkout!.step,
      at,
      after,
      cards: yield* Effect.forEach(placed, (p) => get(w.alice.id, p.id))
    }
  }))
  assert.equal(r.checkout, "stuck")
  assert.deepEqual(r.stuck.map((c) => [c.step, GAVE_UP_AT.exec(c.error)?.[1]]), [
    ["stuck", "confirm"],
    ["stuck", "fail"]
  ], "each card says where it gave up")
  assert.equal(r.at, "fail")
  assert.deepEqual(r.after, ["settled", "failed"])
  assert.equal(r.cards[0]!.redemption?.code, "ABC-123", "the code it already had")
  assert.deepEqual(w.settles(), [{ delivered: [0], failed: [1] }], "settled once, as it was")
  assert.equal(w.calls.filter((c) => c.startsWith("order:")).length, 1, "never ordered again")
  assert.equal(w.calls.filter((c) => c === "pay").length, 1, "never paid again")
})

test("a checkout that gave up at delivery goes back to asking Bitrefill; at admit or pay, to what it saved, so nothing is charged or paid twice", async () => {
  const slow = world({ real: true, guest: true, bitrefillDown: "delivery" })
  const d = await slow.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", slow.alice.id)
    const p = yield* slow.buy()
    const sql = yield* SqlClient.SqlClient
    yield* sql`UPDATE checkouts SET attempts = 12`
    yield* reconcilePass
    const stuck = (yield* rowOf(p.id)).step
    const at = yield* retryPurchase(p.id)
    return {
      stuck,
      at,
      row: yield* rowOf(p.id),
      checkout: (yield* sql<{ step: string; error: string | null }>`SELECT step, error FROM checkouts`)[0]!
    }
  }))
  assert.equal(d.stuck, "stuck")
  assert.equal(d.at, "delivery")
  assert.deepEqual([d.row.step, d.row.attempts, d.row.due], ["delivery", 0, true], "due on the reconciler's next pass")
  assert.deepEqual(d.checkout, { step: "delivery", error: null })
  assert.equal(slow.usdcOf(slow.payees[0]!), 10_000_000n)

  // Its admission or payment was saved and landed, but the server lost track of it (say, the RPC) and gave up. Retry
  // now looks the saved transaction up first, finds it landed, and goes on from it.
  const gaveUp = (step: "admit" | "pay") =>
    Effect.gen(function*() {
      const w = world({ real: true, guest: true })
      const r = yield* Effect.promise(() =>
        w.run(Effect.gen(function*() {
          yield* withEmail("alice@example.com", w.alice.id)
          w.faults.set(step, "crash")
          const p = yield* w.buy()
          const column = step === "admit" ? "admit_tx" : "pay_tx"
          const saved = (yield* checkoutOf(p.id))[column]!
          yield* w.sw.chain.submit(Buffer.from(saved.bytes, "base64"))
          const sql = yield* SqlClient.SqlClient
          yield* sql`UPDATE checkouts SET attempts = 12`
          yield* reconcilePass
          const stuck = (yield* rowOf(p.id)).step
          const at = yield* retryPurchase(p.id)
          yield* reconcilePass
          return {
            stuck,
            at,
            after: yield* settled(p.id),
            resumed: (yield* checkoutOf(p.id))[column]!.signature === saved.signature
          }
        }))
      )
      return { ...r, w }
    })
  for (const step of ["admit", "pay"] as const) {
    const { stuck, at, after, resumed, w } = await Effect.runPromise(gaveUp(step))
    assert.deepEqual([stuck, at, after, resumed], ["stuck", step, "settled", true], step)
    assert.equal(w.customer().checkouts, 1n, `${step}: admitted once`)
    assert.equal(balanceOf(w), 490 * USDC, `${step}: charged once`)
    assert.deepEqual(w.payees.map((x) => w.usdcOf(x)), [10_000_000n], `${step}: one invoice, paid once`)
  }
})

test("the same cart sent twice at once is one checkout, returned to both", async () => {
  const w = world()
  const asked = keys(10)
  const [a, b] = await w.run(Effect.all([w.cart(asked), w.cart(asked)], { concurrency: "unbounded" }))
  assert.deepEqual(a.map((p) => p.id), b.map((p) => p.id))
  assert.equal(new Set(a.map((p) => p.checkoutId)).size, 1)
  assert.equal(w.calls.filter((c) => c === "admit").length, 1, "admitted once")
  assert.equal(w.admitted().length, 10)
})

test("a copy keeps its own order and the other copy gets the other, even once Bitrefill lists them the other way for good", async () => {
  // Two copies of one card: the first arrives at once; from the second round on Bitrefill lists the orders reversed.
  const w = world({
    real: true,
    guest: true,
    deliveries: [["Delivered", "Pending"], ["Delivered", "Pending"], ["Delivered", "Delivered"]],
    listed: [[0, 1], [1, 0], [1, 0]]
  })
  const r = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    const placed = yield* w.cart(keys(2))
    const first = yield* Effect.forEach(placed, (p) => settled(p.id))
    yield* reconcilePass
    return { first, cards: yield* Effect.forEach(placed, (p) => get(w.alice.id, p.id)) }
  }))
  assert.deepEqual(
    r.first,
    ["settled", "delivery"],
    "the second copy still on its way, never given the first copy's order"
  )
  assert.deepEqual(r.cards.map((p) => p.redemption?.code), ["ABC-123", "ABC-124"], "each its own order's code")
  assert.deepEqual(w.alerts.filter((a) => /already has/.test(a)), [], "nothing for a human to untangle")
  assert.deepEqual(w.settles(), [{ delivered: [0], failed: [] }, { delivered: [1], failed: [] }])
})

test("cards sent back to delivery by the runbook's restart take their own orders again, and settle", async () => {
  // Both cards have their codes, but the RPC doesn't take the settlement for six hours of retries.
  const w = world({ real: true, guest: true })
  w.faults.set("settle", "down")
  const restart = /Restart a purchase[^]*?```sql\n([^]*?)```/.exec(
    readFileSync(new URL("../../../deploy/RUNBOOK.md", import.meta.url), "utf8")
  )![1]!
  const r = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    const placed = yield* w.cart(keys(2))
    const sql = yield* SqlClient.SqlClient
    yield* sql`UPDATE checkouts SET attempts = 12`
    yield* reconcilePass
    const stuck = yield* Effect.forEach(placed, (p) => Effect.map(rowOf(p.id), (row) => row.step))
    // The RPC is back, and an operator runs the restart block as the runbook shows it.
    w.faults.delete("settle")
    const [{ checkout_id }] = (yield* sql<{ checkout_id: string }>`SELECT checkout_id FROM purchases LIMIT 1`) as [
      { checkout_id: string }
    ]
    const statements = restart.replace(/--.*$/gm, "").replaceAll("<checkout_id>", checkout_id).split(";").map((x) =>
      x.trim()
    )
    yield* sql.withTransaction(
      Effect.forEach(statements.filter((x) => x && !/^(BEGIN|COMMIT)$/i.test(x)), (x) => sql.unsafe(x))
    )
    yield* reconcilePass
    return {
      stuck,
      after: yield* Effect.forEach(placed, (p) => settled(p.id)),
      cards: yield* Effect.forEach(placed, (p) => get(w.alice.id, p.id))
    }
  }))
  assert.deepEqual(r.stuck, ["stuck", "stuck"])
  assert.deepEqual(r.after, ["settled", "settled"])
  assert.deepEqual(r.cards.map((p) => p.redemption?.code), ["ABC-123", "ABC-124"])
  assert.deepEqual(
    w.alerts.filter((a) => /already has/.test(a)),
    [],
    "a card may always take the order it already holds"
  )
  assert.equal(w.calls.filter((c) => c === "pay").length, 1, "never paid again")
})

test("Bitrefill's guest limits, as one rule the shop and the bot share", () => {
  assert.equal(guestLimitRefusal({ orders: 11, day: 0, month: 0 }, 4_000_000, 4), undefined)
  assert.equal(
    guestLimitRefusal({ orders: 12, day: 0, month: 0 }, 4_000_000, 4),
    "Bitrefill allows 15 cards a day per email; this cart would go over it. Try fewer cards or wait a day."
  )
  assert.match(
    guestLimitRefusal({ orders: 0, day: 450_000_000, month: 450_000_000 }, 60_000_000, 1) ?? "",
    /a day per email; this one would go over it/
  )
  assert.match(
    guestLimitRefusal({ orders: 0, day: 0, month: 950_000_000 }, 60_000_000, 2) ?? "",
    /a month per email; this cart would go over it/
  )
})

test("Bitrefill's word on an invoice is kept without emails, and said once: our payment unseen 5 minutes after it landed, taken as partial, a card addressed elsewhere", async () => {
  const unpaid = (recipients: Array<string>, partial: boolean): InvoiceFacts => ({
    status: "unpaid",
    created: "2026-12-01T00:00:00.000Z",
    payment: { txIds: ["someone-elses"], partial },
    orders: [{ status: "created" }],
    recipients
  })
  const watch = (invoice: InvoiceFacts) => {
    const w = world({ real: true, guest: true, deliveries: [["Pending"], ["Pending"], ["Pending"]], invoice })
    return w.run(Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient
      yield* withEmail("alice@example.com", w.alice.id)
      yield* w.buy()
      const first = [...w.alerts]
      yield* sql`UPDATE checkouts SET ordered_at = now() - interval '6 minutes'`
      yield* reconcilePass
      yield* reconcilePass
      const [co] = yield* sql<
        { bitrefill: unknown; bitrefill_said: ReadonlyArray<string> }
      >`SELECT bitrefill, bitrefill_said FROM checkouts`
      return { first, all: w.alerts, co: co! }
    }))
  }
  const off = await watch(unpaid(["mallory@example.com"], true))
  const about = (alerts: ReadonlyArray<string>) =>
    alerts.filter((a) => /Bitrefill invoice: inv-/.test(a)).map((a) => a.replace(/ \(Checkout: .*$/, ""))
  assert.deepEqual(about(off.first), [
    "Bitrefill took a payment as partial: Bitrefill says our payment for an invoice was short of its price. What to do: Ask Bitrefill support, naming the invoice (deploy/RUNBOOK.md).",
    "A card went to another email: Bitrefill addressed a guest's card to an email other than the one on their checkout. What to do: Ask Bitrefill support, naming the invoice (deploy/RUNBOOK.md)."
  ], "at once; the payment has only just landed")
  assert.equal(about(off.all).length, 3, "each once, however often the invoice is read")
  assert.match(
    about(off.all)[2]!,
    /^Bitrefill hasn't seen our payment: We paid a Bitrefill invoice 6 minutes ago, and Bitrefill still hasn't seen the payment\. What to do: Ask Bitrefill support/
  )
  assert.ok(!off.all.join(" ").includes("mallory") && !off.all.join(" ").includes("alice@"), "no email in an alert")
  assert.deepEqual([...off.co.bitrefill_said].sort(), ["partial", "recipient", "unseen"])
  assert.deepEqual(off.co.bitrefill, {
    status: "unpaid",
    created: "2026-12-01T00:00:00.000Z",
    payment: { txIds: ["someone-elses"], partial: true },
    orders: [{ status: "created" }]
  }, "kept, without the recipients")

  // Their own Checkout Email, however Bitrefill writes it, and a whole payment: only the unseen payment is said.
  const fine = await watch(unpaid([" Alice@Example.com"], false))
  assert.deepEqual(about(fine.all).map((a) => a.split(" ").slice(0, 4).join(" ")), ["Bitrefill hasn't seen our"])
})
