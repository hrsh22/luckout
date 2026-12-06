import { type Mode, NewPurchase } from "@luckout/api"
import { Effect } from "effect"
import assert from "node:assert/strict"
import { test } from "node:test"
import { Purchases } from "./Purchases.ts"
import { USDC, world, keys, rowOf, settled, SMALL, atNormal, plays, quoteOf, setMin } from "./PurchasesTesting.ts"

// Purchases end to end, Lucky Buys. The world they run in: PurchasesTesting.ts.

// ---------- Lucky Buys ----------

test("a Lucky Buy is admitted at the Lucky Amount it was accepted under; a Normal one with none", async () => {
  const lucky = world({ mode: { lucky: 1 } })
  const r = await lucky.run(Effect.flatMap(lucky.buy(), (p) => rowOf(p.id)))
  assert.equal(r.quoted_lucky_amount, "10000000", "the program's quote when it was accepted: the whole card")
  assert.equal(lucky.admitted()[0]!.lucky_amount, 10_000_000n)
  assert.equal(lucky.admitted()[0]!.max_price, 12_000_000n)

  const normal = world()
  await normal.run(normal.buy())
  assert.equal(normal.admitted()[0]!.mode.kind, "Normal")
  assert.equal(normal.admitted()[0]!.lucky_amount, 0n)
})

test("the Lucky Amount the customer saw is the one bound; an impossible one is refused", async () => {
  const w = world({ mode: { lucky: 1 } })
  const create = (luckyAmount: number) =>
    Purchases.use((p) =>
      p.create(
        w.alice.id,
        new NewPurchase({
          voucherId: "test-card",
          value: "10",
          mode: { lucky: 1 },
          maxPrice: 11_200_000,
          luckyAmount,
          idempotencyKey: crypto.randomUUID()
        })
      )
    )
  const r = await w.run(Effect.gen(function*() {
    const p = yield* create(5_000_000)
    const bad = yield* create(20_000_000).pipe(Effect.flip)
    return { row: yield* rowOf(p.id), bad }
  }))
  assert.equal(r.row.quoted_lucky_amount, "5000000", "what the customer saw, not the program's quote now")
  assert.equal(w.admitted()[0]!.lucky_amount, 5_000_000n)
  assert.equal(r.bad._tag, "PurchaseInvalid", "more than the price can never have been quoted")
  assert.equal(w.admitted().length, 1)
})

test("a Lucky Buy is checked against what the program will debit before anything is signed", async () => {
  // A Lucky Buy on the whole $10 costs $12; the balance covers the card but not that.
  const poor = world({ mode: { lucky: 1 }, balance: 10_600_000 })
  const short = await poor.run(poor.buy().pipe(Effect.flip))
  assert.match(short.message, /Insufficient balance/)
  assert.deepEqual(poor.calls, [], "nothing signed")
  // A maximum under the Lucky price: the program would refuse it, after the operator paid to ask.
  const w = world({ mode: { lucky: 1 } })
  const low = await w.run(
    Purchases.use((p) =>
      p.create(
        w.alice.id,
        new NewPurchase({
          voucherId: "test-card",
          value: "10",
          mode: { lucky: 1 },
          maxPrice: 10_000_000,
          luckyAmount: 6_000_000,
          idempotencyKey: crypto.randomUUID()
        })
      )
    ).pipe(Effect.flip)
  )
  assert.match(low.message, /Price changed/)
  assert.deepEqual(w.calls, [], "nothing signed")
  // The quote the customer saw, as the program gives it now, goes through.
  const ok = world({ mode: { lucky: 1 } })
  assert.equal((await ok.run(ok.buy())).status, "delivered")
  assert.deepEqual(ok.calls, ["admit", "order", "settle", "finish_draw"])
})

test("a Lucky card the reserve no longer covers is refused before anything is signed, so the customer confirms again", async () => {
  const w = world({ mode: { lucky: 1 } })
  w.withdrawReserve(w.config().free_reserve)
  const e = await w.run(w.cart(keys(2)).pipe(Effect.flip))
  assert.match(e.message, /^Card 10: That quote is out of date/)
  assert.deepEqual(w.calls, [])
})

test("a Lucky cart confirmed under a smaller reserve is admitted as confirmed; a card the reserve no longer covers is refused before signing", async () => {
  // A $12 reserve, half of it the most one card may win: $10 cards play $5 of it at most. Confirmed at $4, the first
  // locks $4 and leaves the second $3.33. Had it played its most, it would leave the second less than $3.
  const w = world()
  w.owner("set_cashback_cap", { fixed: 50_000_000n, reserve_bps: 5_000 })
  w.withdrawReserve(w.config().free_reserve - 12_000_000n)
  const card = (luckyAmount: number) =>
    new NewPurchase({
      voucherId: "test-card",
      value: "10",
      mode: { lucky: 1 },
      luckyAmount,
      maxPrice: 10_000_000 + luckyAmount / 5,
      idempotencyKey: crypto.randomUUID()
    })
  const r = await w.run(Effect.gen(function*() {
    // $5 for the second card is more than the first leaves it: the program would refuse it.
    const stale = yield* Purchases.use((p) => p.createCart(w.alice.id, [card(4_000_000), card(5_000_000)])).pipe(
      Effect.flip
    )
    const signed = [...w.calls]
    const placed = yield* Purchases.use((p) => p.createCart(w.alice.id, [card(4_000_000), card(3_000_000)]))
    return { stale, signed, steps: yield* Effect.forEach(placed, (p) => settled(p.id)) }
  }))
  assert.match(r.stale.message, /^Card 10: That quote is out of date/)
  assert.deepEqual(r.signed, [], "nothing signed for the stale cart")
  assert.deepEqual(r.steps, ["settled", "settled"])
  assert.deepEqual(w.admitted().map((a) => [a.lucky_amount, a.max_price]), [
    [4_000_000n, 10_800_000n],
    [3_000_000n, 10_600_000n]
  ])
})

test("Lucky cards playing less than the smallest Lucky Checkout together are quoted and bought at the normal price; at or over it they play", async () => {
  const w = world({ mode: { lucky: 1 }, price: SMALL })
  const p = w.sw.program
  const r = await w.run(Effect.gen(function*() {
    // Any Lucky card plays at the program's first setting (0.5 USDC); the owner raises it here.
    yield* setMin(w, 2_500_000)
    const one = { ...(yield* Purchases.use((s) => s.quote("test-card", "10", 1))) }
    const carts = yield* Effect.forEach([1, 2, 3], quoteOf)
    // Sent as a client that never read the quote would send them: Classic, at the Classic price.
    const alone = yield* w.buy()
    const two = yield* w.cart(keys(2))
    // Classic as their Default Mode, with no mode sent: still Normal, never left to the program to refuse.
    w.sw.send(
      [
        p.instruction(
          "set_default_mode",
          { wallet: w.alice.wallet.publicKey, config: p.config, customer: p.customer(w.alice.wallet.publicKey) },
          { mode: { kind: "Lucky", fields: [1] } }
        )
      ],
      [w.alice.wallet]
    )
    const byDefault = yield* Purchases.use((s) =>
      s.create(
        w.alice.id,
        new NewPurchase({
          voucherId: "test-card",
          value: "10",
          maxPrice: 1_500_000,
          idempotencyKey: crypto.randomUUID()
        })
      )
    )
    return { one, carts, alone, two, byDefault }
  }))
  assert.deepEqual(r.one, atNormal, "one card alone: the normal price, and says why")
  assert.deepEqual(r.carts, [[atNormal], [plays, plays], [plays, plays, plays]])
  assert.deepEqual([r.alone, ...r.two, r.byDefault].map((x) => [x.status, x.mode]), [
    ["delivered", "normal"],
    ["delivered", { lucky: 1 }],
    ["delivered", { lucky: 1 }],
    ["delivered", "normal"]
  ])
  assert.deepEqual(w.admitted().map((a) => [a.mode.kind, a.max_price]), [
    ["Normal", 1_250_000n],
    ["Lucky", 1_500_000n],
    ["Lucky", 1_500_000n],
    ["Normal", 1_250_000n]
  ])
})

test("the smallest Lucky Checkout is read from Config: the owner's change applies to the next quote and purchase", async () => {
  const w = world({ mode: { lucky: 1 }, price: SMALL })
  const r = await w.run(Effect.gen(function*() {
    yield* setMin(w, 1_000_000)
    const lower = yield* quoteOf(1)
    const alone = yield* w.buy()
    yield* setMin(w, 5_000_000)
    const higher = yield* quoteOf(3)
    const three = yield* w.cart(keys(3))
    return { lower, alone, higher, three }
  }))
  assert.deepEqual(r.lower, [plays])
  assert.deepEqual(r.alone.mode, { lucky: 1 })
  assert.deepEqual(r.higher, [atNormal, atNormal, atNormal])
  assert.deepEqual(r.three.map((x) => [x.status, x.mode]), Array.from({ length: 3 }, () => ["delivered", "normal"]))
  assert.deepEqual(w.admitted().map((a) => a.mode.kind), ["Lucky", "Normal", "Normal", "Normal"])
})

test("a card whose price rose since it was confirmed is refused before anything is signed; a drop buys at the lower price", async () => {
  // The card is $10 now. Lucky Buys here play their whole price at a 20% premium.
  const w = world({ price: 10 * USDC })
  const lucky = { lucky: 1 }
  const buy = (cards: ReadonlyArray<{ mode: Mode; maxPrice: number; luckyAmount?: number }>) => {
    const items = cards.map((c) =>
      new NewPurchase({ voucherId: "test-card", value: "10", ...c, idempotencyKey: crypto.randomUUID() })
    )
    return items.length === 1
      ? Effect.map(Purchases.use((p) => p.create(w.alice.id, items[0]!)), (p) => [p])
      : Purchases.use((p) => p.createCart(w.alice.id, items))
  }
  // Confirmed at $8: $8 in Normal, $9.60 for a Lucky Buy on the whole $8.
  const normalUp = { mode: "normal" as const, maxPrice: 8_000_000 }
  const luckyUp = { mode: lucky, luckyAmount: 8_000_000, maxPrice: 9_600_000 }
  // Confirmed at $12: $12 in Normal, $14.40 for a Lucky Buy on the whole $12.
  const normalDown = { mode: "normal" as const, maxPrice: 12_000_000 }
  const luckyDown = { mode: lucky, luckyAmount: 12_000_000, maxPrice: 14_400_000 }
  // Price unchanged, and the reserve has grown since a Lucky Buy on $5 of it was confirmed at $11: still exactly $11.
  const luckyGrown = { mode: lucky, luckyAmount: 5_000_000, maxPrice: 11_000_000 }
  const r = await w.run(Effect.gen(function*() {
    const refused: Array<string> = []
    for (const cards of [[normalUp], [luckyUp], [normalDown, luckyUp], [luckyDown, normalUp]]) {
      refused.push((yield* Effect.flip(buy(cards))).message)
    }
    const signed = [...w.calls]
    const bought = [
      ...(yield* buy([normalDown])),
      ...(yield* buy([luckyDown])),
      ...(yield* buy([normalDown, luckyDown])),
      ...(yield* buy([luckyGrown]))
    ]
    return { refused, signed, bought: yield* Effect.forEach(bought, (p) => settled(p.id)) }
  }))
  assert.deepEqual(r.refused.map((m) => /Price changed since you confirmed; please confirm again/.test(m)), [
    true,
    true,
    true,
    true
  ])
  assert.deepEqual(r.signed, [], "nothing signed, so none of it counts as a refusal against the customer")
  assert.deepEqual(
    r.bought,
    ["settled", "settled", "settled", "settled", "settled"],
    "four refusals later the customer still buys"
  )
  assert.deepEqual(w.admitted().map((a) => [a.reference_price, a.lucky_amount]), [
    [10_000_000n, 0n],
    [10_000_000n, 10_000_000n],
    [10_000_000n, 0n],
    [10_000_000n, 10_000_000n],
    [10_000_000n, 5_000_000n]
  ], "at today's lower price, a whole-price Lucky Buy on the whole of it")
})
