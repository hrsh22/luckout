import { Keypair, PublicKey } from "@solana/web3.js"
import { Effect, Fiber } from "effect"
import { SqlClient } from "effect/sql"
import assert from "node:assert/strict"
import { test } from "node:test"
import { decodeEvents, type DrawEvent } from "./Program.ts"
import { Purchases } from "./Purchases.ts"
import {
  USDC,
  OUTPUT,
  setOperator,
  world,
  type World,
  balanceOf,
  keys,
  hex,
  rowOf,
  checkoutOf,
  settled,
  until,
  stepIs,
  reconcilePass,
  promote,
  get,
  withEmail
} from "./PurchasesTesting.ts"

// Purchases end to end, a single card through to the program's Checkouts and Draws. The world they run in: PurchasesTesting.ts.

test("a purchase walks every step and shows the code only once delivered", async () => {
  const w = world()
  const p = await w.run(w.buy())
  assert.equal(p.status, "delivered")
  assert.equal(p.redemption?.code, "ABC-123")
  assert.equal(p.currency, "USD", "the card's own currency, for showing its value")
  assert.deepEqual(w.calls, ["admit", "order", "settle"])
})

test("a delivered card's use-by date is kept outside its sealed code, so the card's page can show it before buying", async () => {
  const w = world()
  const r = await w.run(Effect.gen(function*() {
    yield* w.buy()
    const purchases = yield* Purchases
    const fresh = yield* purchases.useBy("test-card")
    const other = yield* purchases.useBy("amazon-us")
    const sql = yield* SqlClient.SqlClient
    yield* sql`UPDATE purchases SET created_at = now() - interval '61 days'`
    return { fresh, other, stale: yield* purchases.useBy("test-card") }
  }))
  assert.deepEqual(
    r,
    { fresh: "2027-03-30T00:00:00.000Z", other: undefined, stale: undefined },
    "only this card's, and only from the last 60 days"
  )
})

test("the same idempotency key never buys twice", async () => {
  const w = world()
  const [a, b] = await w.run(Effect.all([w.buy("same-key-1"), w.buy("same-key-1")]))
  assert.equal(a.id, b.id)
  assert.deepEqual(w.calls, ["admit", "order", "settle"])
})

test("an account with no Balance is refused before anything is signed", async () => {
  const never = world({ balance: null })
  const e = await never.run(never.buy().pipe(Effect.flip))
  assert.match(e.message, /No balance yet/)
  const empty = world({ balance: 0 })
  const f = await empty.run(empty.buy().pipe(Effect.flip))
  assert.match(f.message, /Insufficient balance/)
  for (const x of [never, empty]) assert.deepEqual(x.calls, [])
})

test("over the per-purchase limit is refused before anything is signed", async () => {
  const w = world({ limits: { perPurchase: 5 * USDC, daily: 1_000 * USDC } })
  const e = await w.run(w.buy().pipe(Effect.flip))
  assert.match(e.message, /per-purchase spending limit/)
  assert.deepEqual(w.calls, [])
})

// ---------- the program (ADR-0015) ----------

test("a guest card is debited onchain, paid once from the Pay Wallet and delivered; settle repays the Pay Wallet and closes the Checkout", async () => {
  const w = world({ real: true, guest: true })
  const r = await w.run(Effect.gen(function*() {
    yield* withEmail("  Alice@Example.com ", w.alice.id)
    const p = yield* w.buy()
    const sql = yield* SqlClient.SqlClient
    const [stored] = yield* sql<{ email: string }>`SELECT email FROM checkout_emails WHERE account_id = ${w.alice.id}`
    const seen = yield* Purchases.use((s) => s.checkoutEmail(w.alice.id))
    return { p, co: yield* checkoutOf(p.id), stored: stored!.email, seen }
  }))
  assert.equal(r.p.status, "delivered")
  assert.equal(r.p.redemption?.code, "ABC-123")
  assert.deepEqual(w.calls, ["admit", "order:alice@example.com", "pay", "delivery:secret-token", "settle"])
  // Admitted under the customer's first Checkout number, debited from their Balance.
  const customer = w.customer()
  assert.equal(customer.balance, 490_000_000n)
  assert.equal(customer.checkouts, 1n)
  assert.equal(r.co.number, "0")
  assert.equal(r.co.address, w.sw.program.checkout(w.alice.wallet.publicKey, 0n).toBase58())
  assert.equal(r.p.admitTx, r.co.admit_tx?.signature)
  // The Pay Wallet paid the invoice's own wallet, once, and settle paid it back.
  assert.equal(w.payees.length, 1)
  assert.equal(r.co.pay_to, w.payees[0]!.toBase58())
  assert.equal(w.usdcOf(w.payees[0]!), 10_000_000n)
  assert.deepEqual(w.settles(), [{ delivered: [0], failed: [] }])
  assert.equal(w.float(), 1_000_000_000n, "repaid in full")
  assert.equal(w.checkout(r.co.address!), undefined, "the Checkout account closed")
  assert.ok(!r.stored.includes("alice"), "the email is sealed at rest")
  assert.deepEqual({ needed: r.seen.needed, email: r.seen.email }, { needed: true, email: "alice@example.com" })
  assert.deepEqual(
    r.seen.used,
    { orders: 1, day: 10_000_000, month: 10_000_000 },
    "what the email has used of a guest's limits"
  )
})

test("a 15-card Lucky cart is admitted, paid and settled as one; the buy answers with the codes and every Draw's result together", async () => {
  const w = world({ mode: { lucky: 1 }, real: true, guest: true })
  const r = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    const sql = yield* SqlClient.SqlClient
    const placed = yield* w.cart(keys(15))
    const [co] = yield* sql<{ step: string; address: string }>`SELECT step, address FROM checkouts`
    const rows = yield* sql<
      { step: string; round: number; draw: { cashback: string; answer?: string; input: string } }
    >`
      SELECT step, round, draw FROM purchases ORDER BY position`
    return { co: co!, placed, rows }
  }))
  assert.deepEqual(
    r.placed.map((p) => [p.status, !!p.redemption, !!p.draw]),
    Array(15).fill(["delivered", true, true]),
    "answered with the codes and the results"
  )
  assert.equal(r.co.step, "done")
  assert.deepEqual(r.rows.map((x) => [x.step, x.round]), Array(15).fill(["settled", 0]), "one request for every card")
  assert.equal(new Set(r.placed.map((p) => p.checkoutId)).size, 1, "one checkout")
  assert.deepEqual(w.calls, [
    "admit",
    "order:alice@example.com",
    "pay",
    "delivery:secret-token",
    "settle",
    "finish_draw"
  ])
  assert.deepEqual(w.ordered, [15], "one invoice")
  assert.equal(w.usdcOf(w.payees[0]!), 150_000_000n, "one payment")
  assert.deepEqual(w.settles(), [{ delivered: Array.from({ length: 15 }, (_, i) => i), failed: [] }])
  const draws = w.draws()
  assert.equal(draws.length, 15)
  r.placed.forEach((p, i) =>
    assert.equal(p.draw?.cashback, Number(draws.find((d) => d.card === i)!.cashback), `card ${i}: the program's Draw`)
  )
  for (const row of r.rows) {
    assert.ok(row.draw.answer, "kept with MagicBlock's answer")
    assert.equal(row.draw.input, hex(draws[0]!.input), "and the VRF input the program kept")
  }
  const total = r.rows.reduce((s, row) => s + BigInt(row.draw.cashback), 0n)
  assert.equal(total, w.customer().cashback_received, "every Cashback reached the customer's Balance")
  assert.equal(w.checkout(r.co.address), undefined, "the Checkout account closed")
  assert.equal(
    Effect.runSync(w.sw.chain.accounts([w.sw.program.randomness(new PublicKey(r.co.address), 0)]))[0],
    undefined,
    "and so did its Randomness account"
  )
})

test("a Draw MagicBlock hasn't answered 10 s after delivery: the buy answers with the code and the Draw pending, and it finishes once the answer comes", async () => {
  const w = world({ mode: { lucky: 1 }, autoAnswer: false, drawWait: 1_000 })
  const r = await w.run(Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const started = Date.now()
    const p = yield* w.buy()
    const waited = Date.now() - started
    const [co] = yield* sql<{ step: string; address: string }>`SELECT step, address FROM checkouts`
    w.sw.answer(new PublicKey(co!.address), 0, OUTPUT)
    yield* reconcilePass
    yield* stepIs("settled")
    return { p, waited, co: co!, after: yield* get(w.alice.id, p.id) }
  }))
  assert.equal(r.p.status, "delivered")
  assert.ok(r.p.redemption, "the code came at once")
  assert.equal(r.p.draw, undefined, "the Draw was still running")
  assert.ok(r.waited >= 1_000, `it waited for the Draw first (${r.waited} ms)`)
  assert.equal(r.co.step, "draw")
  assert.equal(r.after.draw?.cashback, Number(w.draws()[0]!.cashback), "finished later, by the reconciler")
  assert.ok(r.after.draw?.proof, "with its Draw Proof")
  assert.match(w.notices.at(-1) ?? "", /Draw: /, "and Telegram hears its result")
})

test("an admission saved before a crash is resumed as signed; one whose blockhash expired is signed again under the same Checkout number", async () => {
  const w = world()
  const r = await w.run(Effect.gen(function*() {
    w.faults.set("admit", "crash")
    const first = yield* w.buy()
    const saved = yield* checkoutOf(first.id)
    const untouched = balanceOf(w)
    yield* reconcilePass
    const resumed = yield* get(w.alice.id, first.id)
    // The next one crashes too, and its blockhash expires before the reconciler comes by.
    w.faults.set("admit", "crash")
    const second = yield* w.buy()
    const lost = yield* checkoutOf(second.id)
    w.sw.expire()
    yield* reconcilePass
    return {
      first,
      saved,
      untouched,
      resumed,
      lost,
      again: yield* get(w.alice.id, second.id),
      after: yield* checkoutOf(second.id)
    }
  }))
  assert.equal(r.first.status, "pending")
  assert.equal(r.saved.number, "0")
  assert.equal(r.untouched, 500 * USDC, "never sent: nothing charged yet")
  assert.equal(r.resumed.status, "delivered")
  assert.equal(r.resumed.admitTx, r.saved.admit_tx!.signature, "the very transaction it saved")
  assert.equal(r.lost.number, "1")
  assert.equal(r.again.status, "delivered")
  assert.notEqual(r.after.admit_tx!.signature, r.lost.admit_tx!.signature, "signed again")
  assert.equal(r.after.number, "1", "under the same Checkout number")
  assert.equal(w.customer().checkouts, 2n)
  assert.equal(balanceOf(w), 480 * USDC, "each charged once")
  assert.equal(w.calls.filter((c) => c === "admit").length, 2)
})

test("an admission the program refuses leaves every card rejected with the program's own words, and nothing charged", async () => {
  // Each waits for the float, and meanwhile the customer lowers their limit, or the owner takes the reserve out.
  const w = world({ real: true, guest: true, float: 0, repayCap: 0 })
  const r = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    const p = yield* w.buy()
    w.limit(w.alice, 5 * USDC, 1_000 * USDC)
    w.sw.give(w.sw.payWalletUsdc, 100n * BigInt(USDC))
    yield* promote
    yield* settled(p.id)
    yield* until(Effect.sync(() => w.notices.length > 0), "the customer told")
    return { first: p.status, after: yield* get(w.alice.id, p.id), co: yield* checkoutOf(p.id) }
  }))
  assert.equal(r.first, "waiting")
  assert.equal(r.after.status, "rejected")
  assert.equal(r.after.error, "Over the per-purchase spending limit")
  assert.deepEqual(w.calls, ["admit"], "nothing ordered or paid")
  assert.equal(balanceOf(w), 500 * USDC)
  assert.equal(r.co.step, "rejected")
  assert.ok(r.co.admit_tx, "kept: it counts against the account's recent refusals")
  assert.match(w.notices[0]!, /wasn't bought\. Over the per-purchase spending limit/)

  const lucky = world({ real: true, guest: true, float: 0, repayCap: 0, mode: { lucky: 1 } })
  const l = await lucky.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", lucky.alice.id)
    const p = yield* lucky.buy()
    lucky.withdrawReserve(lucky.config().free_reserve)
    lucky.sw.give(lucky.sw.payWalletUsdc, 100n * BigInt(USDC))
    yield* promote
    yield* settled(p.id)
    return yield* get(lucky.alice.id, p.id)
  }))
  assert.equal(l.status, "rejected")
  assert.equal(l.error, "The Cashback Reserve moved since you confirmed; please confirm again")
  assert.equal(balanceOf(lucky), 500 * USDC)
})

test("a request MagicBlock never answered is asked again once their queue lets it go, and its Draw finishes on the new round", async () => {
  // Bought over two minutes ago by our clock, so the server already asks again; MagicBlock's queue lets the request
  // go only once two minutes have passed on the chain's clock too.
  const w = world({ mode: { lucky: 1 }, autoAnswer: false, clock: -200, drawWait: 5_000 })
  const r = await w.run(Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const buying = yield* Effect.forkChild(w.buy())
    yield* stepIs("drawing")
    const [co] = yield* sql<{ address: string }>`SELECT address FROM checkouts`
    const address = new PublicKey(co!.address)
    yield* Effect.sleep("600 millis")
    const early = w.checkout(address)!.rounds
    w.sw.warp(130)
    w.sw.expire()
    yield* until(Effect.sync(() => w.checkout(address)?.rounds === 2), "a second request")
    const moved = w.checkout(address)!.cards[0]!.round
    w.sw.answer(address, 1, OUTPUT)
    const p = yield* Fiber.join(buying)
    yield* stepIs("settled")
    const [row] = yield* sql<
      { step: string; draw: { round: number; request: string } }
    >`SELECT step, draw FROM purchases`
    return { address, early, moved, p, row: row! }
  }))
  assert.equal(r.early, 1, "not while MagicBlock could still answer")
  assert.equal(r.moved, 1, "the card moved to the new request")
  assert.equal(r.p.status, "delivered")
  assert.ok(r.p.draw, "the buy waited for the new request's answer")
  assert.equal(r.row.step, "settled")
  assert.equal(r.row.draw.round, 1)
  assert.equal(r.row.draw.request, w.sw.program.randomness(r.address, 1).toBase58())
  assert.ok(w.calls.includes("request_again"))
  assert.equal(w.alerts.filter((a) => /asked again/.test(a)).length, 1, "one alert, for the request that went through")
  assert.equal(w.checkout(r.address), undefined)
})

test("a Draw someone else finished first is recorded from their transaction, with its proof", async () => {
  const w = world({ mode: { lucky: 1 }, autoAnswer: false, drawWait: 1_000 })
  const r = await w.run(Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const buying = yield* Effect.forkChild(w.buy())
    yield* stepIs("drawing")
    const [co] = yield* sql<{ address: string }>`SELECT address FROM checkouts`
    const address = new PublicKey(co!.address)
    // Anyone may finish a Draw: once MagicBlock has answered, someone does, before the server's next look. The Checkout
    // closes with it.
    const { program } = w.sw
    w.sw.answer(address, 0, OUTPUT)
    const finish = w.sw.send(
      [
        program.instruction(
          "finish_draw",
          {
            config: program.config,
            customer: program.customer(w.alice.wallet.publicKey),
            checkout: address,
            randomness: program.randomness(address, 0),
            randomness_payer: w.sw.feePayer.publicKey,
            checkout_payer: w.checkout(address)!.payer,
            event_authority: program.eventAuthority,
            program: program.id
          },
          { round: 0 }
        )
      ],
      []
    )
    const answered = yield* Fiber.join(buying)
    yield* stepIs("settled")
    // The buy answered before the Draw; the customer's page reads it again.
    const p = yield* Effect.flatMap(Purchases, (s) => s.get(w.alice.id, answered.id))
    const [row] = yield* sql<{ step: string; draw: { finish: string } }>`SELECT step, draw FROM purchases`
    return { address, finish, p, row: row! }
  }))
  const ran = Effect.runSync(w.sw.chain.landed(r.finish))!
  const theirs = decodeEvents(ran.logs, ran.inner).find((e) => e.name === "Drawn")!.data as unknown as DrawEvent
  assert.equal(w.checkout(r.address), undefined, "their transaction closed the Checkout")
  assert.equal(r.p.status, "delivered")
  assert.equal(r.row.step, "settled")
  assert.equal(r.row.draw.finish, r.finish, "the proof names their transaction")
  assert.deepEqual(
    r.p.draw?.proof,
    { tx: r.finish, checkout: r.address.toBase58(), card: 0 },
    "the customer's link to its Draw Proof"
  )
  assert.equal(r.p.draw?.cashback, Number(theirs.cashback))
  assert.equal(r.p.draw?.finalPrice, Number(theirs.final_price))
  assert.equal(r.p.draw?.seed, hex(theirs.seed))
  assert.equal(r.p.draw?.gameVersion, 1)
  assert.ok(!w.calls.includes("finish_draw"), "ours was never needed")
})

test("a Draw finished in the same transaction as another Checkout's is recorded from its own Checkout's event", async () => {
  const w = world({ mode: { lucky: 1 }, autoAnswer: false, drawWait: 1_000 })
  const r = await w.run(Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const buying = yield* Effect.forkChild(Effect.all([w.buy(), w.buy(undefined, w.bob.id)], { concurrency: 2 }))
    yield* until(
      Effect.map(
        sql<{ n: number }>`SELECT count(*)::int AS n FROM purchases WHERE step = 'drawing'`,
        (r) => r[0]?.n === 2
      ),
      "both drawing"
    )
    const rows = yield* sql<{ account_id: string; address: string }>`SELECT account_id, address FROM checkouts`
    const at = (id: string) => new PublicKey(rows.find((c) => c.account_id === id)!.address)
    const alices = at(w.alice.id)
    const bobs = at(w.bob.id)
    const { program } = w.sw
    const finish = (who: PublicKey, address: PublicKey, output: Uint8Array) => {
      w.sw.answer(address, 0, output)
      return program.instruction(
        "finish_draw",
        {
          config: program.config,
          customer: program.customer(who),
          checkout: address,
          randomness: program.randomness(address, 0),
          randomness_payer: w.sw.feePayer.publicKey,
          checkout_payer: w.checkout(address)!.payer,
          event_authority: program.eventAuthority,
          program: program.id
        },
        { round: 0 }
      )
    }
    // One transaction finishes bob's card 0 first, then alice's card 0.
    const tx = w.sw.send(
      [
        finish(w.bob.wallet.publicKey, bobs, OUTPUT),
        finish(w.alice.wallet.publicKey, alices, OUTPUT.map((b) => b ^ 0xff))
      ],
      []
    )
    yield* Fiber.join(buying)
    yield* until(
      Effect.map(
        sql<{ n: number }>`SELECT count(*)::int AS n FROM purchases WHERE step = 'settled'`,
        (r) => r[0]?.n === 2
      ),
      "both settled"
    )
    const drawn = yield* sql<
      { account_id: string; draw: { checkout: string; seed: string; finish: string } }
    >`SELECT account_id, draw FROM purchases`
    return { tx, alices, bobs, drawn }
  }))
  const ran = Effect.runSync(w.sw.chain.landed(r.tx))!
  const events = decodeEvents(ran.logs, ran.inner).filter((e) => e.name === "Drawn").map((e) =>
    e.data as unknown as DrawEvent
  )
  const own = (address: PublicKey) => events.find((d) => d.checkout.equals(address))!
  const alices = r.drawn.find((d) => d.account_id === w.alice.id)!.draw
  const bobs = r.drawn.find((d) => d.account_id === w.bob.id)!.draw
  assert.equal(alices.finish, r.tx)
  assert.equal(alices.seed, hex(own(r.alices).seed), "alice's card records her own Checkout's Draw")
  assert.equal(bobs.seed, hex(own(r.bobs).seed))
  assert.equal(alices.checkout, r.alices.toBase58(), "and names its Checkout, for its Draw Proof link")
  assert.equal(bobs.checkout, r.bobs.toBase58())
})

test("a card the customer reclaimed after 24 hours is recorded as reclaimed when we settle, and the rest still settle", async () => {
  // A cart of two: Bitrefill takes a day, the customer reclaims the first card, then both arrive.
  const w = world({ real: true, guest: true, deliveries: [["Pending", "Pending"]] })
  const reclaim = (x: World, address: PublicKey, card: number) => {
    const { program } = x.sw
    x.sw.send(
      [
        program.instruction(
          "reclaim",
          {
            wallet: x.alice.wallet.publicKey,
            config: program.config,
            customer: program.customer(x.alice.wallet.publicKey),
            checkout: address,
            checkout_payer: x.checkout(address)!.payer
          },
          { card }
        )
      ],
      [x.alice.wallet]
    )
  }
  const r = await w.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", w.alice.id)
    const placed = yield* w.cart(keys(2))
    const co = yield* checkoutOf(placed[0]!.id)
    w.sw.warp(24 * 3_600 + 60)
    reclaim(w, new PublicKey(co.address!), 0)
    yield* reconcilePass
    return { co, cards: yield* Effect.forEach(placed, (p) => get(w.alice.id, p.id)) }
  }))
  assert.deepEqual(r.cards.map((p) => p.status), ["failed", "delivered"])
  assert.equal(r.cards[0]!.error, "You reclaimed the full amount after 24 hours.")
  assert.equal(r.cards[1]!.redemption?.code, "ABC-124")
  assert.deepEqual(
    w.settles(),
    [{ delivered: [1], failed: [] }],
    "the refused settlement changed nothing; a fresh one settled the other card"
  )
  assert.equal(balanceOf(w), 490 * USDC, "the reclaimed card's money is back")
  assert.match(w.alerts.join(" "), /A delivered card was refunded: .*closed it as reclaimed/)
  assert.equal(w.checkout(r.co.address!), undefined)

  // One card alone: reclaiming it closed its Checkout, so there's nothing to sign.
  const one = world({ real: true, guest: true, deliveries: [["Pending"]] })
  const p = await one.run(Effect.gen(function*() {
    yield* withEmail("alice@example.com", one.alice.id)
    const p = yield* one.buy()
    const co = yield* checkoutOf(p.id)
    one.sw.warp(24 * 3_600 + 60)
    reclaim(one, new PublicKey(co.address!), 0)
    yield* reconcilePass
    return yield* get(one.alice.id, p.id)
  }))
  assert.equal(p.status, "failed")
  assert.equal(p.error, "You reclaimed the full amount after 24 hours.")
  assert.ok(!one.calls.includes("settle"))
  assert.equal(balanceOf(one), 500 * USDC)
})

test("a stuck card the customer reclaimed is closed as failed; if we had delivered it, the admin hears its cost is ours", async () => {
  // Delivered, but settle is refused until it gives up: the card is stuck with its code. A day later the customer reclaims.
  const w = world({ onOrder: (sw) => setOperator(sw, Keypair.generate().publicKey) })
  const r = await w.run(Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const card = (id: string) =>
      sql<
        { step: string; error: string | null; coded: boolean }
      >`SELECT step, error, redemption IS NOT NULL AS coded FROM purchases WHERE id = ${id}`.pipe(
        Effect.map((rows) => rows[0]!)
      )
    const p = yield* w.buy()
    yield* sql`UPDATE checkouts SET attempts = 12`
    yield* reconcilePass
    const stuck = yield* card(p.id)
    const co = yield* checkoutOf(p.id)
    const { program } = w.sw
    w.sw.warp(24 * 3_600 + 60)
    w.sw.send(
      [
        program.instruction(
          "reclaim",
          {
            wallet: w.alice.wallet.publicKey,
            config: program.config,
            customer: program.customer(w.alice.wallet.publicKey),
            checkout: new PublicKey(co.address!),
            checkout_payer: w.checkout(co.address!)!.payer
          },
          { card: 0 }
        )
      ],
      [w.alice.wallet]
    )
    yield* Purchases.use((s) => s.settleClosed)
    return { p, stuck, after: yield* card(p.id) }
  }))
  assert.deepEqual([r.stuck.step, r.stuck.coded], ["stuck", true])
  assert.deepEqual([r.after.step, r.after.error], ["failed", "Reclaimed"])
  assert.equal(balanceOf(w), 500 * USDC, "the customer has their money back")
  assert.match(
    w.alerts.at(-1) ?? "",
    new RegExp(
      `^A delivered card was refunded: .*closed it as reclaimed.* The card's cost is ours\\. \\(Purchase: ${r.p.id}\\)$`
    )
  )
})

test("a refused settlement whose cards are still open onchain waits with their codes showing, and the next try signs afresh", async () => {
  // The owner moves the operator role away while the card is on its way; then back.
  const stranger = Keypair.generate().publicKey
  const w = world({ onOrder: (sw) => setOperator(sw, stranger) })
  const r = await w.run(Effect.gen(function*() {
    const p = yield* w.buy()
    const step = (yield* rowOf(p.id)).step
    setOperator(w.sw, w.sw.operator.publicKey)
    yield* reconcilePass
    return { p, step, after: yield* get(w.alice.id, p.id) }
  }))
  assert.deepEqual([r.p.status, r.p.redemption?.code], ["delivered", "ABC-123"], "Bitrefill delivered it (ADR-0018)")
  assert.equal(r.p.settleTx, undefined)
  assert.equal(r.step, "confirm", "left for the reconciler")
  assert.equal(r.after.status, "delivered")
  assert.deepEqual(w.calls, ["admit", "order", "settle", "settle"])
})
