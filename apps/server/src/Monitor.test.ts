import { address, lamports } from "@solana/kit"
import { type PublicKey } from "@solana/web3.js"
import { ConfigProvider, Effect, Layer } from "effect"
import { SqlClient } from "effect/sql"
import assert from "node:assert/strict"
import { test } from "node:test"
import { Alerts, plain } from "./Alerts.ts"
import { Bitrefill, type InvoiceFacts } from "./Bitrefill.ts"
import { DbMemory } from "./Db.ts"
import {
  checkBalances,
  COSIGN_ALERT,
  invoiceWord,
  LOW_LINES,
  Monitor,
  refundReminders,
  refundWatch,
  setAlertLine
} from "./Monitor.ts"
import { decodeAccount, encode } from "./Program.ts"
import { sealWith } from "./Seal.ts"
import { CHECKOUT_OPEN_STEPS, OPEN_STEPS } from "./Purchases.ts"
import { Chain, Solana, SolanaUnavailable } from "./Solana.ts"
import {
  fakeBitrefill,
  paidCheckout,
  sendUsdc,
  solanaLayer,
  solanaWorld,
  type SolanaWorld,
  usdcWallet
} from "./testing.ts"

// The Monitor on an in-memory database and the real program on LiteSVM. Its first round runs as soon as its layer is
// built: seed the database, build it, read the alerts.

const USDC = 1_000_000n

/** A world whose Pay Wallet has its float, so only what a test changes raises an alert. */
const healthyWorld = () => {
  const world = solanaWorld()
  world.give(world.payWalletUsdc, 200n * USDC)
  return world
}

/** Sets a token account's balance outright. */
const setTokens = (world: SolanaWorld, account: PublicKey, amount: bigint) => {
  const a = world.svm.getAccount(address(account.toBase58()))
  if (!a.exists) throw new Error("no such token account")
  const data = Buffer.from(a.data)
  data.writeBigUInt64LE(amount, 64)
  world.svm.setAccount({ ...a, data })
}

/** Changes Config's fields outright, as only the program could. */
const patchConfig = (world: SolanaWorld, change: Record<string, unknown>) => {
  const a = world.svm.getAccount(address(world.program.config.toBase58()))
  if (!a.exists) throw new Error("no Config")
  const data = Buffer.from(a.data)
  const out: Array<Uint8Array> = [data.subarray(0, 8)]
  encode({ defined: { name: "Config" } }, { ...decodeAccount<Record<string, unknown>>("Config", data), ...change }, out)
  const next = Buffer.alloc(data.length)
  Buffer.concat(out).copy(next)
  world.svm.setAccount({ ...a, data: next })
}

const setSol = (world: SolanaWorld, key: PublicKey, sol: bigint) => {
  const a = world.svm.getAccount(address(key.toBase58()))
  if (!a.exists) throw new Error("no such account")
  world.svm.setAccount({ ...a, lamports: lamports(sol) })
}

/** A chain whose RPC doesn't answer. */
const down = (world: SolanaWorld) => {
  const e = new SolanaUnavailable({ message: "accounts: fetch failed" })
  return Chain.of({ ...world.chain, accounts: () => Effect.fail(e), balance: () => Effect.fail(e) })
}

const monitorWith = (
  world: SolanaWorld,
  alerts: Array<string>,
  chain: Chain["Service"] = world.chain,
  cosigns?: Array<[string, number]>
) =>
  Monitor.pipe(Layer.provide(Layer.mergeAll(
    cosigns
      ? Layer.effect(Solana, Effect.map(Solana, (s) => Solana.of({ ...s, cosignsToday: Effect.succeed(cosigns) })))
        .pipe(Layer.provide(solanaLayer({ ...world, chain })))
      : solanaLayer({ ...world, chain }),
    Layer.succeed(Bitrefill, fakeBitrefill()),
    Layer.succeed(
      Alerts,
      Alerts.of({ admin: (t) => Effect.sync(() => void alerts.push(plain(t))), customer: () => Effect.succeed(true) })
    )
  )))

const round = (
  world: SolanaWorld,
  seed: Effect.Effect<unknown, unknown, SqlClient.SqlClient>,
  o: { env?: Record<string, string>; chain?: Chain["Service"]; cosigns?: Array<[string, number]> } = {}
) => {
  const alerts: Array<string> = []
  return Effect.runPromise(
    Effect.gen(function*() {
      yield* seed
      yield* Layer.build(monitorWith(world, alerts, o.chain, o.cosigns))
      yield* Effect.sleep("300 millis")
      return alerts
    }).pipe(
      Effect.scoped,
      Effect.provide(DbMemory),
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: o.env ?? {} })))
    )
  )
}

const healthy = healthyWorld()

const purchaseAt = (step: string, minutesAgo: number) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (
      sql
    ) => sql`WITH co AS (INSERT INTO checkouts (account_id, step) VALUES ('test', 'done') RETURNING id) INSERT INTO purchases (checkout_id, account_id, idempotency_key, voucher_id, voucher_name, package_value, reference_price, step, created_at)
        VALUES ((SELECT id FROM co), 'alice', ${crypto.randomUUID()}, 'amazon-us', 'Card', '10', 10000000, ${step}, now() - make_interval(mins => ${minutesAgo}))`
  )

test("a purchase unfinished after 15 minutes raises an alert at every open step, `pay` included", async () => {
  for (const step of OPEN_STEPS) {
    const alerts = await round(healthy, purchaseAt(step, 20))
    assert.ok(
      alerts.some((a) => a.includes("1 purchase isn't finished after 15 minutes")),
      `${step}: ${JSON.stringify(alerts)}`
    )
  }
  assert.deepEqual(await round(healthy, purchaseAt("pay", 5)), [], "a young one is left alone")
})

test("Solana being unreachable never hides the purchase alerts", async () => {
  const alerts = await round(healthy, Effect.all([purchaseAt("pay", 20), purchaseAt("stuck", 1)]), {
    chain: down(healthy)
  })
  assert.ok(alerts.some((a) => a.startsWith("A purchase is stuck")), JSON.stringify(alerts))
  assert.ok(alerts.some((a) => a.includes("1 purchase isn't finished after 15 minutes")), JSON.stringify(alerts))
})

test("a Draw still unfinished after 10 minutes raises an alert; a younger one doesn't", async () => {
  const drawing = (minutesAgo: number) =>
    Effect.flatMap(
      SqlClient.SqlClient,
      (sql) =>
        sql`INSERT INTO checkouts (account_id, step, updated_at) VALUES ('alice', 'draw', now() - make_interval(mins => ${minutesAgo}))`
    )
  assert.deepEqual(await round(healthy, drawing(5)), [])
  assert.deepEqual(await round(healthy, Effect.all([drawing(11), drawing(5)])), [
    "Draws are stuck: A checkout has waited over 10 minutes for a Draw. MagicBlock usually answers in a second. What to do: The server keeps asking. If this repeats, check MagicBlock's status."
  ])
})

test("the reconciler's index covers every open step", async () => {
  const def = await Effect.runPromise(
    Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql<{ indexdef: string }>`SELECT indexdef FROM pg_indexes WHERE indexname = 'purchases_open'`
    ).pipe(
      Effect.map((r) => r[0]!.indexdef),
      Effect.provide(DbMemory)
    )
  )
  for (const step of OPEN_STEPS) assert.ok(def.includes(`'${step}'`), `${step} missing from: ${def}`)
})

test("the checkout reconciler's index covers every open checkout step", async () => {
  const def = await Effect.runPromise(
    Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql<{ indexdef: string }>`SELECT indexdef FROM pg_indexes WHERE indexname = 'checkouts_open'`
    ).pipe(
      Effect.map((r) => r[0]!.indexdef),
      Effect.provide(DbMemory)
    )
  )
  for (const step of CHECKOUT_OPEN_STEPS) assert.ok(def.includes(`'${step}'`), `${step} missing from: ${def}`)
})

// ---------- the money: solvency, and the keys that keep purchases going ----------

test("the Vault must hold every Balance, the reserve and the Proceeds: drained below them, the owner hears at once", async () => {
  const world = healthyWorld()
  const alice = world.shopper()
  world.give(alice.usdc, 120n * USDC)
  const p = world.program
  world.send(
    [
      p.instruction("deposit_for", {
        config: p.config,
        customer: p.customer(alice.wallet.publicKey),
        source: alice.usdc,
        vault: p.vault,
        vault_authority: p.vaultAuthority
      })
    ],
    []
  )
  const known = Effect.flatMap(
    SqlClient.SqlClient,
    (sql) =>
      sql`INSERT INTO known_accounts (account_id) VALUES (${alice.wallet.publicKey.toBase58()}), ('not-a-wallet')`
  )
  assert.deepEqual(await round(world, known), [], "the reserve's $1,000 and alice's $120, all there")
  setTokens(world, p.vault, 1_100n * USDC)
  const alerts = await round(world, known)
  assert.equal(alerts.length, 1)
  assert.match(
    alerts[0]!,
    /^The Vault holds less than it owes: It holds \$1100\.00, but .* add up to \$1120\.00\. .* What to do: Pause the program in Admin now, then investigate\. \(Balances: \$120\.00; Reserve and Proceeds: \$1000\.00; Open checkouts: \$0\.00; Less advanced: \$0\.00; Vault: \w+\)$/
  )
})

test("an open Checkout's advance is its own money gone to the Pay Wallet, never a hole in the Vault", async () => {
  const world = healthyWorld()
  const alice = world.shopper()
  world.give(alice.usdc, 120n * USDC)
  const p = world.program
  const wallet = alice.wallet.publicKey
  const checkout = p.checkout(wallet, 0n)
  world.send(
    [
      p.instruction("deposit_for", {
        config: p.config,
        customer: p.customer(wallet),
        source: alice.usdc,
        vault: p.vault,
        vault_authority: p.vaultAuthority
      }),
      p.instruction(
        "admit",
        {
          operator: world.operator.publicKey,
          payer: world.feePayer.publicKey,
          config: p.config,
          customer: p.customer(wallet),
          checkout
        },
        {
          number: 0n,
          cards: [{ reference_price: 50n * USDC, mode: { kind: "Normal" }, max_debit: 50n * USDC, lucky_amount: null }]
        }
      ),
      p.instruction(
        "advance",
        {
          operator: world.operator.publicKey,
          config: p.config,
          checkout,
          vault: p.vault,
          vault_authority: p.vaultAuthority,
          pay_wallet: world.payWalletUsdc
        },
        { amount: 30n * USDC }
      )
    ],
    [world.operator]
  )
  const seed = Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.andThen(
      sql`INSERT INTO known_accounts (account_id) VALUES (${wallet.toBase58()})`,
      sql`INSERT INTO checkouts (account_id, step, address) VALUES (${wallet.toBase58()}, 'pay', ${checkout.toBase58()})`
    ))
  assert.deepEqual(
    await round(world, seed),
    [],
    "Balances 70, the card's 50 less 30 advanced, and the reserve's 1,000: all there"
  )
  setTokens(world, p.vault, 1_089n * USDC)
  assert.match(
    (await round(world, seed))[0]!,
    /add up to \$1090\.00\. .*\(Balances: \$70\.00; Reserve and Proceeds: \$1000\.00; Open checkouts: \$50\.00; Less advanced: \$30\.00; /
  )
})

test("the fee payer's SOL and the Pay Wallet's float: said when they drop and once a day while they last, not at each restart; recovered, the next drop is said again", async () => {
  const world = healthyWorld()
  setSol(world, world.feePayer.publicKey, LOW_LINES.feePayer / 2n)
  setTokens(world, world.payWalletUsdc, LOW_LINES.float / 2n)
  const alerts: Array<string> = []
  // One server start: its first round runs at once.
  const start = Effect.scoped(Effect.gen(function*() {
    yield* Layer.build(monitorWith(world, alerts))
    yield* Effect.sleep("300 millis")
  }))
  const said = () => [
    alerts.filter((a) => a.startsWith("The fee payer is running low")).length,
    alerts.filter((a) => a.startsWith("The Pay Wallet is running low")).length
  ]
  const r = await Effect.runPromise(
    Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient
      yield* start
      const dropped = said()
      yield* start
      const restarted = said()
      setSol(world, world.feePayer.publicKey, 100n * LOW_LINES.feePayer)
      setTokens(world, world.payWalletUsdc, 200n * USDC)
      yield* start
      const recovered = said()
      setTokens(world, world.payWalletUsdc, LOW_LINES.float / 2n)
      yield* start
      const droppedAgain = said()
      // A day after it was last said, still low.
      yield* sql`UPDATE settings SET value = jsonb_set(value, '{float}', '0'::jsonb) WHERE key = 'low_balances'`
      yield* start
      return { dropped, restarted, recovered, droppedAgain, dayLater: said() }
    }).pipe(Effect.provide(DbMemory), Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))))
  )
  assert.deepEqual(r, { dropped: [1, 1], restarted: [1, 1], recovered: [1, 1], droppedAgain: [1, 2], dayLater: [1, 3] })
  assert.match(
    alerts.find((a) => a.startsWith("The Pay Wallet is running low"))!,
    /down to \$50\.00, under your \$100\.00 line/
  )
  assert.deepEqual(
    alerts.filter((a) => / is topped up:/.test(a)).map((a) => a.split(":")[0]),
    ["The fee payer is topped up", "The Pay Wallet is topped up"],
    "back over its line, said once"
  )
})

test("the alert lines an admin sets replace the built-in ones", async () => {
  const world = healthyWorld()
  setSol(world, world.feePayer.publicKey, LOW_LINES.feePayer / 2n)
  setTokens(world, world.payWalletUsdc, 200n * USDC)
  const lines = (feePayer: bigint, float: bigint) =>
    Effect.andThen(setAlertLine("feePayer", Number(feePayer), "boss"), setAlertLine("float", Number(float), "boss"))
  const said = (alerts: ReadonlyArray<string>) => alerts.map((a) => a.split(":")[0])
  assert.deepEqual(
    said(await round(world, Effect.void)),
    ["The fee payer is running low"],
    "the built-in lines: 0.5 SOL and $100"
  )
  assert.deepEqual(
    said(await round(world, lines(LOW_LINES.feePayer / 4n, 300n * USDC))),
    ["The Pay Wallet is running low"],
    "the fee payer's line moved under its SOL, the float's over its USDC"
  )
  assert.match(
    (await round(world, lines(LOW_LINES.feePayer, 0n)))[0]!,
    /It has 0\.25 SOL left, under your 0\.5 SOL line/,
    "the alert names the line in use"
  )
})

test("the owner hears when customers' transactions we pay for reach 2,000 in a day, with the busiest account", async () => {
  const many = (n: number): Array<[string, number]> => [["alice", 50], ["bob", n - 50]]
  assert.deepEqual(await round(healthy, Effect.void, { cosigns: many(COSIGN_ALERT - 1) }), [])
  assert.deepEqual(await round(healthy, Effect.void, { cosigns: many(COSIGN_ALERT) }), [
    "Unusually many free transactions: The fee payer paid for 2000 customer transactions today (UTC), across 2 accounts. The most, 1950, were for one account. What to do: Check that account: it may be using up our SOL on purpose. (Busiest account: bob)"
  ])
})

test("the owner hears when today's repayments to the Pay Wallet reach 80% of the daily cap", async () => {
  const world = healthyWorld()
  const today = BigInt(Math.floor(Date.now() / 86_400_000))
  patchConfig(world, { repay_daily_cap: 500n * USDC, repay_day: today, repaid_today: 399n * USDC })
  assert.deepEqual(await round(world, Effect.void), [], "79.8%")
  patchConfig(world, { repaid_today: 400n * USDC })
  assert.deepEqual(await round(world, Effect.void), [
    "Today's repay cap is nearly used: Repayments and advances to the Pay Wallet reached $400.00 of the $500.00 daily cap. Past it, checkouts the float can't cover wait. What to do: If today is busy, raise the repay cap in Admin."
  ])
  patchConfig(world, { repay_day: today - 1n })
  assert.deepEqual(await round(world, Effect.void), [], "yesterday's repayments don't count")
})

test("the balances read right after a top-up say it's topped up at once; two reads at the same moment say a drop once", async () => {
  const { world, alerts, run } = refundWorld()
  setTokens(world, world.payWalletUsdc, LOW_LINES.float / 2n)
  await run(Effect.gen(function*() {
    // The minute's check and the one an admin's Fund starts, together.
    yield* Effect.all([checkBalances, checkBalances], { concurrency: 2, discard: true })
    yield* Effect.sync(() => setTokens(world, world.payWalletUsdc, 200n * USDC))
    yield* checkBalances
  }))
  assert.deepEqual(
    alerts.filter((a) => a.startsWith("The Pay Wallet")).map((a) => a.split(":")[0]),
    ["The Pay Wallet is running low", "The Pay Wallet is topped up"]
  )
})

// Bitrefill's refunds (refundWatch): the real program and real token transfers on LiteSVM, its clock set to now so they
// land after the payments the database records.

/** A world dated now, with its float, and a pass of the watch (or anything else) over one database with its alerts. */
const refundWorld = () => {
  const world = healthyWorld()
  world.warp(Math.floor(Date.now() / 1000))
  const alerts: Array<string> = []
  const reads = { landed: 0 }
  const chain = Chain.of({
    ...world.chain,
    landed: (s) => Effect.suspend(() => (reads.landed++, world.chain.landed(s)))
  })
  const run = <A>(body: Effect.Effect<A, unknown, SqlClient.SqlClient | Solana | Alerts>) =>
    Effect.runPromise(body.pipe(
      Effect.provide(Layer.mergeAll(
        solanaLayer({ ...world, chain }),
        Layer.succeed(
          Alerts,
          Alerts.of({
            admin: (t) => Effect.sync(() => void alerts.push(plain(t))),
            customer: () => Effect.succeed(true)
          })
        ),
        DbMemory
      ))
    ))
  return { world, alerts, reads, run }
}

const claimOf = (id: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) =>
      sql<
        { claimed_tx: string | null; claimed_by: string | null; claimed_from: string | null }
      >`SELECT claimed_tx, claimed_by, claimed_from FROM checkouts WHERE id = ${id}`
  ).pipe(
    Effect.map((r) => r[0]!)
  )

test("Bitrefill's refund from the address we paid is found and said once; an owner's top-up of another amount isn't taken, and nothing is read twice", async () => {
  const { world, alerts, reads, run } = refundWorld()
  const bitrefill = usdcWallet(world)
  const owner = usdcWallet(world, 100n * USDC)
  const r = await run(Effect.gen(function*() {
    const co = yield* paidCheckout(world, {
      invoice: "inv-1",
      payTo: bitrefill,
      amount: 10n * USDC,
      cards: [["failed", 10n * USDC]]
    })
    sendUsdc(world, owner, world.payWalletUsdc, 25n * USDC)
    yield* refundWatch
    const afterTopUp = yield* claimOf(co.id)
    const firstReads = reads.landed
    yield* refundWatch
    const rereads = reads.landed - firstReads
    const refund = sendUsdc(world, bitrefill, world.payWalletUsdc, 10n * USDC)
    yield* refundWatch
    yield* refundWatch
    return { co, afterTopUp, firstReads, rereads, refund, found: yield* claimOf(co.id) }
  }))
  assert.equal(r.afterTopUp.claimed_tx, null, "$25 from the owner isn't the $10 Bitrefill owes")
  assert.equal(r.firstReads, 1, "only what came after our payment: the top-up")
  assert.equal(r.rereads, 0, "the next pass starts where the last stopped")
  assert.deepEqual(r.found, {
    claimed_tx: r.refund,
    claimed_by: "server",
    claimed_from: bitrefill.key.publicKey.toBase58()
  })
  assert.deepEqual(alerts, [
    `Bitrefill's refund arrived: $10.00 for a failed card is back in the Pay Wallet, from the address we paid. Nothing to do. (Checkout: ${r.co.id}; Bitrefill invoice: inv-1; Refund: ${r.refund}; From: ${bitrefill.key.publicKey.toBase58()})`
  ])
})

test("the Vault's repayment to the Pay Wallet is never taken for a refund, even of the same amount", async () => {
  const { world, alerts, run } = refundWorld()
  const alice = world.shopper()
  world.give(alice.usdc, 50n * USDC)
  const wallet = alice.wallet.publicKey
  const r = await run(Effect.gen(function*() {
    const co = yield* paidCheckout(world, {
      invoice: "inv-2",
      payTo: usdcWallet(world),
      amount: 10n * USDC,
      cards: [["failed", 10n * USDC]]
    })
    // Another checkout's $10 card delivered: `settle` repays the Pay Wallet $10 from the Vault, signed by the operator.
    const s = yield* Solana
    const p = s.program
    const checkout = p.checkout(wallet, 0n)
    const none = () => Effect.void
    yield* s.send(
      [p.instruction("deposit_for", {
        config: p.config,
        customer: p.customer(wallet),
        source: alice.usdc,
        vault: p.vault,
        vault_authority: p.vaultAuthority
      })],
      [],
      none
    )
    yield* s.send(
      [
        p.instruction(
          "admit",
          { operator: s.operator, payer: s.feePayer, config: p.config, customer: p.customer(wallet), checkout },
          {
            number: 0n,
            cards: [{
              reference_price: 10n * USDC,
              mode: { kind: "Normal" },
              max_debit: 2n ** 64n - 1n,
              lucky_amount: null
            }]
          }
        )
      ],
      ["operator"],
      none
    )
    const before = world.tokens(world.payWalletUsdc)
    yield* s.send(
      [
        p.instruction(
          "settle",
          {
            operator: s.operator,
            payer: s.feePayer,
            config: p.config,
            customer: p.customer(wallet),
            checkout,
            vault: p.vault,
            vault_authority: p.vaultAuthority,
            pay_wallet: world.payWalletUsdc,
            checkout_payer: s.feePayer
          },
          { delivered: Buffer.from([0]), failed: Buffer.alloc(0) }
        )
      ],
      ["operator"],
      none
    )
    const repaid = world.tokens(world.payWalletUsdc) - before
    yield* refundWatch
    return { repaid, claim: yield* claimOf(co.id) }
  }))
  assert.equal(r.repaid, 10n * USDC)
  assert.equal(r.claim.claimed_tx, null)
  assert.deepEqual(alerts, [])
})

test("two failed invoices of the same amount each take their own refund: the one we paid at the sender's address first, else the oldest, said as unsure", async () => {
  const { world, alerts, run } = refundWorld()
  const [bitA, bitB] = [usdcWallet(world), usdcWallet(world)]
  const exchange = usdcWallet(world, 100n * USDC)
  const r = await run(Effect.gen(function*() {
    const a = yield* paidCheckout(world, {
      invoice: "inv-a",
      payTo: bitA,
      amount: 20n * USDC,
      cards: [["failed", 10n * USDC], ["settled", 10n * USDC]],
      hoursAgo: 3
    })
    const b = yield* paidCheckout(world, {
      invoice: "inv-b",
      payTo: bitB,
      amount: 10n * USDC,
      cards: [["failed", 10n * USDC]],
      hoursAgo: 2
    })
    // B's refund comes first, from B's address: it's B's, though A is older. Then $10 from an exchange: the oldest's.
    const toB = sendUsdc(world, bitB, world.payWalletUsdc, 10n * USDC)
    world.warp(1)
    const toA = sendUsdc(world, exchange, world.payWalletUsdc, 10n * USDC)
    yield* refundWatch
    return { a, b, toA, toB, claimA: yield* claimOf(a.id), claimB: yield* claimOf(b.id) }
  }))
  assert.deepEqual(r.claimB, { claimed_tx: r.toB, claimed_by: "server", claimed_from: bitB.key.publicKey.toBase58() })
  assert.deepEqual(r.claimA, {
    claimed_tx: r.toA,
    claimed_by: "server",
    claimed_from: exchange.key.publicKey.toBase58()
  }, "A owes $10: its failed card, of a $20 invoice")
  assert.equal(alerts.length, 2)
  assert.match(alerts[0]!, /^Bitrefill's refund arrived: .* from the address we paid\. .*Bitrefill invoice: inv-b;/)
  assert.equal(
    alerts[1],
    `A refund may have arrived: $10.00 reached the Pay Wallet that looks like Bitrefill's refund for a failed card, but it came from an address we didn't pay. What to do: Check the transaction. If it isn't the refund, clear the mark on the purchase in Admin. (Checkout: ${r.a.id}; Bitrefill invoice: inv-a; Refund: ${r.toA}; From: ${exchange.key.publicKey.toBase58()})`
  )
})

test("a refund that lands before its card is known to have failed is still matched once it is", async () => {
  const { world, run } = refundWorld()
  const [bitA, bitB] = [usdcWallet(world), usdcWallet(world)]
  const r = await run(Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    // A's refund is owed, so the watch runs; B's card hasn't been seen to fail yet when B's refund lands.
    yield* paidCheckout(world, {
      invoice: "inv-a",
      payTo: bitA,
      amount: 30n * USDC,
      cards: [["failed", 30n * USDC]],
      hoursAgo: 2
    })
    const b = yield* paidCheckout(world, {
      invoice: "inv-b",
      payTo: bitB,
      amount: 12n * USDC,
      cards: [["fail", 12n * USDC]]
    })
    const toB = sendUsdc(world, bitB, world.payWalletUsdc, 12n * USDC)
    yield* refundWatch
    const early = yield* claimOf(b.id)
    yield* sql`UPDATE purchases SET step = 'failed' WHERE checkout_id = ${b.id}`
    yield* refundWatch
    return { toB, early, later: yield* claimOf(b.id) }
  }))
  assert.equal(r.early.claimed_tx, null)
  assert.equal(r.later.claimed_tx, r.toB)
})

test("a refund still missing 3 days after we paid is said once, with what to ask Bitrefill, then again only a week later", async () => {
  const { world, alerts, run } = refundWorld()
  const r = await run(Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const late = yield* paidCheckout(world, {
      invoice: "inv-late",
      payTo: usdcWallet(world),
      amount: 15n * USDC,
      cards: [["failed", 15n * USDC]],
      hoursAgo: 73
    })
    yield* paidCheckout(world, {
      invoice: "inv-young",
      payTo: usdcWallet(world),
      amount: 15n * USDC,
      cards: [["failed", 15n * USDC]],
      hoursAgo: 71
    })
    yield* refundReminders
    yield* refundReminders
    const once = alerts.length
    yield* sql`UPDATE checkouts SET refund_reminded_at = now() - interval '6 days' WHERE id = ${late.id}`
    yield* refundReminders
    const sixDays = alerts.length
    yield* sql`UPDATE checkouts SET refund_reminded_at = now() - interval '8 days' WHERE id = ${late.id}`
    yield* refundReminders
    return { late, once, sixDays }
  }))
  assert.deepEqual([r.once, r.sixDays, alerts.length], [1, 1, 2])
  assert.equal(
    alerts[0],
    `Bitrefill's refund is late: $15.00 for a failed card hasn't come back to the Pay Wallet 3 days after we paid. What to do: Ask Bitrefill support for it, naming the invoice (deploy/RUNBOOK.md). I'll remind you weekly until it's in. (Checkout: ${r.late.id}; Bitrefill invoice: inv-late; Our payment: ${r.late.payment})`
  )
})

// Bitrefill's own word on a refund (invoiceWord): its invoice read with the refund watch, its guest token sealed as
// Purchases keeps it.
const KEY = "22".repeat(32)
/** Bitrefill answers each invoice with `word` for its one failed order; `reads` counts what it was asked. */
const saying = (word: () => boolean | "down", reads: Array<string>) => <A, E, R>(body: Effect.Effect<A, E, R>) =>
  body.pipe(
    Effect.provide(Layer.succeed(
      Bitrefill,
      fakeBitrefill({
        invoice: (id, token) =>
          Effect.suspend(() => {
            reads.push(`${id}:${token}`)
            const w = word()
            return w === "down"
              ? Effect.die("Bitrefill is down")
              : Effect.succeed<InvoiceFacts>({
                status: "complete",
                orders: [{ status: "failed", refunded: w }],
                recipients: ["alice@example.com"]
              })
          })
      })
    )),
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { REDEMPTION_KEY: KEY } })))
  )
const withToken = (id: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) =>
      sql`UPDATE checkouts SET invoice_token = ${
        sealWith(Buffer.from(KEY, "hex"), `invoice:${id}`, `token-${id.slice(0, 4)}`)
      } WHERE id = ${id}`
  )

test("once Bitrefill says it refunded an invoice, a refund a little short of what it owes is taken, its shortfall recorded and said; not before, nor far short", async () => {
  const { world, alerts, run } = refundWorld()
  const bitrefill = usdcWallet(world, 10n * USDC)
  const reads: Array<string> = []
  let refunded: boolean | "down" = false
  const r = await run(
    saying(() => refunded, reads)(Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient
      const co = yield* paidCheckout(world, {
        invoice: "inv-s",
        payTo: bitrefill,
        amount: 10n * USDC,
        cards: [["failed", 10n * USDC]]
      })
      yield* withToken(co.id)
      const row = () =>
        sql<{ bitrefill: InvoiceFacts; refunded: boolean; claimed_tx: string | null; refund_short: string | null }>`
      SELECT bitrefill, bitrefill_refunded_at IS NOT NULL AS refunded, claimed_tx, refund_short::text FROM checkouts WHERE id = ${co.id}`
          .pipe(Effect.map((r) => r[0]!))
      // $7.99 then $9.50 land while Bitrefill still says no: neither is the $10 owed. Once it says yes, $7.99 is still too
      // far short (under 80%), and $9.50 is taken.
      sendUsdc(world, bitrefill, world.payWalletUsdc, 7_990_000n)
      world.warp(1)
      // The owner tops the float up with $9: within 80% of what's owed, but a transfer the owner signed is never a refund.
      sendUsdc(
        world,
        { key: world.owner, usdc: world.tokenAccount(world.owner.publicKey, 9n * USDC) },
        world.payWalletUsdc,
        9n * USDC
      )
      world.warp(1)
      sendUsdc(world, bitrefill, world.payWalletUsdc, 9_500_000n)
      yield* invoiceWord
      yield* refundWatch
      const before = yield* row()
      refunded = "down"
      yield* invoiceWord
      refunded = true
      yield* invoiceWord
      yield* refundWatch
      return { co, before, after: yield* row() }
    }))
  )
  assert.equal(r.before.claimed_tx, null)
  assert.equal(r.before.refunded, false)
  assert.deepEqual(
    r.before.bitrefill,
    { status: "complete", orders: [{ status: "failed", refunded: false }] },
    "kept, without the recipients"
  )
  assert.deepEqual(
    reads,
    Array(3).fill(`inv-s:token-${r.co.id.slice(0, 4)}`),
    "read with its own token on each pass, one it couldn't read logged"
  )
  assert.equal(r.after.refunded, true)
  assert.equal(r.after.refund_short, "500000", "the $9.50 from Bitrefill, not the owner's $9")
  assert.ok(r.after.claimed_tx)
  assert.match(
    alerts.at(-1)!,
    /^Bitrefill's refund arrived: \$9\.50 for a failed card is back in the Pay Wallet, from the address we paid\. That's \$0\.50 less than the \$10\.00 owed: Bitrefill says it refunded, so the rest counts as its fee\. Nothing to do\. \(Checkout: \S+; Bitrefill invoice: inv-s;/
  )
})

test("a day after Bitrefill said it refunded with nothing matching here, the admins hear once that it went elsewhere; then weekly", async () => {
  const { world, alerts, run } = refundWorld()
  const r = await run(Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const co = yield* paidCheckout(world, {
      invoice: "inv-e",
      payTo: usdcWallet(world),
      amount: 12n * USDC,
      cards: [["failed", 12n * USDC]],
      hoursAgo: 30
    })
    yield* sql`UPDATE checkouts SET bitrefill_refunded_at = now() - interval '23 hours' WHERE id = ${co.id}`
    yield* refundReminders
    const early = alerts.length
    yield* sql`UPDATE checkouts SET bitrefill_refunded_at = now() - interval '25 hours' WHERE id = ${co.id}`
    yield* refundReminders
    yield* refundReminders
    const once = alerts.length
    // Past the 3 days, the weekly reminder carries on from it.
    yield* sql`UPDATE checkouts SET ordered_at = now() - interval '4 days', refund_reminded_at = now() - interval '8 days' WHERE id = ${co.id}`
    yield* refundReminders
    return { co, early, once }
  }))
  assert.deepEqual([r.early, r.once, alerts.length], [0, 1, 2])
  assert.equal(
    alerts[0],
    `Bitrefill's refund went missing: Bitrefill says it refunded $12.00 for a failed card over a day ago, but nothing matching reached the Pay Wallet. What to do: Ask Bitrefill support where they sent it, naming the invoice (deploy/RUNBOOK.md). I'll remind you weekly until it's in. (Checkout: ${r.co.id}; Bitrefill invoice: inv-e; Our payment: ${r.co.payment})`
  )
  assert.equal(alerts[1], alerts[0])
})
