import {
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync
} from "@solana/spl-token"
import { Keypair, type PublicKey, Transaction } from "@solana/web3.js"
import { NodeHttpServer } from "@effect/platform-node"
import { ConfigProvider, Context, Effect, Layer, ManagedRuntime } from "effect"
import { FetchHttpClient, HttpRouter } from "effect/http"
import { SqlClient } from "effect/sql"
import { createHmac } from "node:crypto"
import assert from "node:assert/strict"
import { test } from "node:test"
import { Alerts, plain } from "./Alerts.ts"
import { DbMemory } from "./Db.ts"
import { Deposits, DepositsWebhook, Watchlist, WatchlistUnavailable } from "./Deposits.ts"
import { Solana } from "./Solana.ts"
import { Swap } from "./Swap.ts"
import { solanaLayer, solanaWorld } from "./testing.ts"

const USDC = 1_000_000n

/**
 * `env`: server settings over the test world's own. `watch`: what Alchemy answers when the webhook's list changes;
 * each change is kept in `watching`.
 */
const setup = (
  env: Record<string, string> = {},
  watch: (addresses: ReadonlyArray<string>) => Effect.Effect<void, WatchlistUnavailable> = () => Effect.void
) => {
  const world = solanaWorld()
  const watching: Array<ReadonlyArray<string>> = []
  const watchlist = Layer.succeed(
    Watchlist,
    Watchlist.of({
      add: (addresses) => Effect.andThen(Effect.sync(() => void watching.push(addresses)), watch(addresses))
    })
  )
  const told: Array<[string, string]> = []
  const alerted: Array<string> = []
  const alerts = Layer.succeed(
    Alerts,
    Alerts.of({
      admin: (t) => Effect.sync(() => void alerted.push(plain(t))),
      customer: (a, t) => Effect.sync(() => (told.push([a, t]), true))
    })
  )
  const solana = solanaLayer({ ...world, env: { ...world.env, ...env } })
  // SOL at $150: what opening a USDC account costs a withdrawal.
  const swap = Layer.succeed(
    Swap,
    Swap.of({
      tokens: Effect.succeed([]),
      transaction: () => Effect.die("not expected"),
      held: () => Effect.succeed([]),
      solPrice: Effect.succeed(150)
    })
  )
  // One database and one Deposits for the whole test, as in the server.
  const runtime = ManagedRuntime.make(
    Deposits.layer.pipe(Layer.provideMerge(Layer.mergeAll(solana, DbMemory, alerts, swap, watchlist)))
  )
  const run = <A, E>(f: Effect.Effect<A, E, Deposits | Solana | SqlClient.SqlClient>) => runtime.runPromise(f)
  return { world, told, alerted, watching, run, done: () => runtime.dispose() }
}

/** What the customer's wallet does with a prepared transaction: signs it, and hands it back. */
const signAs = (wallet: Keypair, transaction: string) => {
  const tx = Transaction.from(Buffer.from(transaction, "base64"))
  tx.partialSign(wallet)
  return tx.serialize({ requireAllSignatures: false }).toString("base64")
}

/** A new customer who signed in once (so the sweep knows them) and made the one-time approval. */
const approved = (run: ReturnType<typeof setup>["run"]) =>
  run(Effect.gen(function*() {
    const wallet = Keypair.generate()
    const sql = yield* SqlClient.SqlClient
    yield* sql`INSERT INTO known_accounts (account_id) VALUES (${wallet.publicKey.toBase58()})`
    const deposits = yield* Deposits
    const solana = yield* Solana
    const { transaction, token } = yield* deposits.approval(wallet.publicKey.toBase58(), { lucky: 1 })
    yield* solana.cosign(signAs(wallet, transaction), token, wallet.publicKey.toBase58())
    return wallet
  }))

const usdcOf = (world: ReturnType<typeof solanaWorld>, wallet: PublicKey) =>
  getAssociatedTokenAddressSync(world.mint, wallet)

test("the one-time approval opens the customer's account and makes the Vault's authority their delegate; we pay for it", async () => {
  const { world, run, done } = setup()
  const wallet = await approved(run)
  const { customer, status } = await run(Effect.gen(function*() {
    return {
      customer: yield* (yield* Solana).customer(wallet.publicKey),
      status: yield* (yield* Deposits).status(wallet.publicKey.toBase58())
    }
  }))
  assert.deepEqual(customer?.default_mode, { kind: "Lucky", fields: [1] }, "opened on the Default Mode they chose")
  assert.deepEqual(status, { address: wallet.publicKey.toBase58(), approved: true, waiting: 0 })
  const [account, stranger] = await run(Effect.gen(function*() {
    const deposits = yield* Deposits
    return [
      yield* deposits.account(wallet.publicKey.toBase58()),
      yield* deposits.account(Keypair.generate().publicKey.toBase58())
    ]
  }))
  assert.deepEqual(account && { ...account, day: 0 }, {
    balance: "0",
    per_purchase_limit: "200000000",
    daily_limit: "1000000000",
    day: 0,
    spent_today: "0",
    default_mode: { lucky: 1 },
    premiums_paid: "0",
    cashback_received: "0"
  }, "what the app reads: the new account, on its mode and the default limits")
  assert.equal(stranger, null, "no approval yet, no account")
  assert.equal(world.svm.getBalance(wallet.publicKey.toBase58() as never) ?? 0n, 0n, "the customer spent no SOL")
  await done()
})

test("the sweep moves what arrived into the Balance, from 1 USDC; less waits for more", async () => {
  const { world, told, run, done } = setup()
  const wallet = await approved(run)
  const usdc = usdcOf(world, wallet.publicKey)
  world.give(usdc, 999_999n)
  await run(Effect.flatMap(Deposits, (d) => d.sweep))
  assert.equal(world.tokens(usdc), 999_999n, "less than 1 USDC waits")
  world.give(usdc, 5n * USDC)
  await run(Effect.flatMap(Deposits, (d) => d.sweep))
  const customer = await run(Effect.flatMap(Solana, (s) => s.customer(wallet.publicKey)))
  assert.equal(customer?.balance, 5n * USDC + 999_999n)
  assert.equal(world.tokens(usdc), 0n)
  assert.match(told.at(-1)![1], /\$6\.00 arrived/)
  await done()
})

test("the fee payer signs only a transaction we prepared, unchanged, and signed by its customer", async () => {
  const { world, run, done } = setup()
  const wallet = Keypair.generate()
  const errors = await run(Effect.gen(function*() {
    const deposits = yield* Deposits
    const solana = yield* Solana
    const a = yield* deposits.approval(wallet.publicKey.toBase58(), "normal")
    const b = yield* deposits.approval(Keypair.generate().publicKey.toBase58(), "normal")
    const flip = (e: Effect.Effect<unknown, { readonly message: string }>) =>
      Effect.map(Effect.flip(e), (x) => x.message)
    return [
      yield* flip(solana.cosign(a.transaction, a.token, wallet.publicKey.toBase58())),
      yield* flip(solana.cosign(signAs(wallet, a.transaction), b.token, wallet.publicKey.toBase58())),
      yield* flip(solana.cosign("junk", a.token, wallet.publicKey.toBase58()))
    ]
  }))
  assert.match(errors[0]!, /isn't signed by its customer/)
  assert.match(errors[1]!, /isn't the one we prepared/)
  assert.match(errors[2]!, /isn't a transaction/)
  assert.equal(
    world.svm.getAccount(usdcOf(world, wallet.publicKey).toBase58() as never).exists,
    false,
    "nothing was sent"
  )
  await done()
})

test("the fee payer co-signs an account's transaction only for that account, and only so many a day for each", async () => {
  const { run, done } = setup({ SOLANA_DAILY_COSIGNS: "3" })
  // Each approval is its account's first co-sign of the day.
  const wallet = await approved(run)
  const other = await approved(run)
  const [id, otherId] = [wallet.publicKey.toBase58(), other.publicKey.toBase58()]
  const r = await run(Effect.gen(function*() {
    const deposits = yield* Deposits
    const solana = yield* Solana
    const flip = (e: Effect.Effect<unknown, { readonly message: string }>) =>
      Effect.map(Effect.flip(e), (x) => x.message)
    const limits = (key: Keypair, n: bigint, account = key.publicKey.toBase58()) =>
      Effect.flatMap(
        deposits.limits(key.publicKey.toBase58(), n, 2n ** 64n - 1n),
        (l) => solana.cosign(signAs(key, l.transaction), l.token, account)
      )
    // Sent from another account's session: refused, and not counted against either.
    const notYours = yield* flip(limits(wallet, 7n, otherId))
    yield* limits(wallet, 2n)
    yield* limits(wallet, 3n)
    const over = yield* flip(limits(wallet, 4n))
    // The other account's day is its own.
    yield* limits(other, 5n)
    return {
      notYours,
      over,
      mine: yield* solana.customer(wallet.publicKey),
      theirs: yield* solana.customer(other.publicKey)
    }
  }))
  assert.match(r.notYours, /isn't yours/)
  assert.match(r.over, /That's 3 transactions today/)
  assert.equal(r.mine?.per_purchase_limit, 3n, "the third went through, the fourth didn't")
  assert.equal(r.theirs?.per_purchase_limit, 5n)
  assert.ok(id !== otherId)
  await done()
})

test("an approval another app replaced is noticed once: what arrives waits, and the customer and the admin are told", async () => {
  const { world, told, alerted, run, done } = setup()
  const wallet = await approved(run)
  const usdc = usdcOf(world, wallet.publicKey)
  // Another app's approval: the delegate is someone else now.
  const a = world.svm.getAccount(usdc.toBase58() as never)
  if (!a.exists) throw new Error("no USDC account")
  const data = Buffer.from(a.data)
  Keypair.generate().publicKey.toBuffer().copy(data, 76)
  world.svm.setAccount({ ...a, data })
  world.give(usdc, 2n * USDC)
  await run(Effect.flatMap(Deposits, (d) => d.sweep))
  await run(Effect.flatMap(Deposits, (d) => d.sweep))
  assert.equal(world.tokens(usdc), 2n * USDC, "nothing moved")
  assert.equal(told.filter(([, t]) => /approval for Luckout was replaced/.test(t)).length, 1, "told once")
  assert.deepEqual(alerted.filter((t) => t.includes(wallet.publicKey.toBase58())).map((t) => /replaced/.test(t)), [
    true
  ], "the admin hears once")
  const status = await run(Effect.flatMap(Deposits, (d) => d.status(wallet.publicKey.toBase58())))
  assert.equal(status.approved, false)
  await done()
})

test("a deposit that keeps failing alerts the admin, in the same words for the account each time, so at most hourly", async () => {
  const { world, alerted, run, done } = setup()
  const wallet = await approved(run)
  const usdc = usdcOf(world, wallet.publicKey)
  world.give(usdc, 2n * USDC)
  // A frozen USDC account: every deposit_for from it fails.
  const setState = (state: number) => {
    const a = world.svm.getAccount(usdc.toBase58() as never)
    if (!a.exists) throw new Error("no USDC account")
    const data = Buffer.from(a.data)
    data[108] = state
    world.svm.setAccount({ ...a, data })
  }
  setState(2)
  const sweep = () => run(Effect.flatMap(Deposits, (d) => d.sweep))
  const about = () => alerted.filter((t) => t.includes(wallet.publicKey.toBase58()))
  await sweep()
  await sweep()
  assert.deepEqual(about(), [], "a failure or two may be a blip")
  await sweep()
  await sweep()
  assert.equal(about().length, 2)
  assert.match(about()[0]!, /^A customer's deposits keep failing:/)
  assert.equal(new Set(about()).size, 1, "one text, so Alerts sends it at most once an hour")
  // It works again: the count starts over.
  setState(1)
  // A new blockhash, as the chain moves on: the same deposit under the old one would be a duplicate of the failed one.
  world.expire()
  await sweep()
  assert.equal(world.tokens(usdc), 0n)
  world.give(usdc, 2n * USDC)
  setState(2)
  await sweep()
  assert.equal(about().length, 2)
  await done()
})

/** A USDC account's rent (lamports): 293 bytes at 5,080 a byte, LiteSVM's rate and mainnet's as ADR-0015 read it. */
const RENT = 1_488_440n
const lamportsOf = (world: ReturnType<typeof solanaWorld>, k: PublicKey) =>
  world.svm.getBalance(k.toBase58() as never) ?? 0n
const messageOf = <A, R>(e: Effect.Effect<A, { readonly message: string }, R>) =>
  Effect.map(Effect.flip(e), (x) => x.message)
/** The owner of `usdc` empties it and closes it, taking its rent back. */
const close = (world: ReturnType<typeof solanaWorld>, owner: Keypair, usdc: PublicKey) =>
  world.send(
    [
      ...(world.tokens(usdc) > 0n
        ? [
          createTransferCheckedInstruction(
            usdc,
            world.mint,
            world.payWalletUsdc,
            owner.publicKey,
            world.tokens(usdc),
            6
          )
        ]
        : []),
      createCloseAccountInstruction(usdc, owner.publicKey, owner.publicKey)
    ],
    [owner]
  )

test("a withdrawal to an address with no USDC account pays for opening it, from the amount, at SOL's price; one with an account pays nothing", async () => {
  const { world, run, done } = setup()
  const wallet = await approved(run)
  world.give(usdcOf(world, wallet.publicKey), 5n * USDC)
  await run(Effect.flatMap(Deposits, (d) => d.sweep))
  const id = wallet.publicKey.toBase58()
  const to = Keypair.generate().publicKey
  const r = await run(Effect.gen(function*() {
    const deposits = yield* Deposits
    const solana = yield* Solana
    const fee = yield* deposits.withdrawalFee(id, to.toBase58())
    const unagreed = yield* messageOf(deposits.withdrawal(id, 2_000_000, to.toBase58(), 0))
    const tooSmall = yield* messageOf(deposits.withdrawal(id, fee, to.toBase58(), fee))
    const before = lamportsOf(world, world.feePayer.publicKey)
    const w = yield* deposits.withdrawal(id, 2_000_000, to.toBase58(), fee)
    const first = yield* solana.cosign(signAs(wallet, w.transaction), w.token, wallet.publicKey.toBase58())
    const spent = before - lamportsOf(world, world.feePayer.publicKey)
    const feeNow = yield* deposits.withdrawalFee(id, to.toBase58())
    const w2 = yield* deposits.withdrawal(id, 1_000_000, to.toBase58(), 0)
    const second = yield* solana.cosign(signAs(wallet, w2.transaction), w2.token, wallet.publicKey.toBase58())
    const l = yield* deposits.limits(id, 50_000_000n, 2n ** 64n - 1n)
    const limits = yield* solana.cosign(signAs(wallet, l.transaction), l.token, wallet.publicKey.toBase58())
    // As the submit route does with each one; again changes nothing.
    for (const o of [first, second, limits, first]) yield* deposits.record(id, o)
    const sql = yield* SqlClient.SqlClient
    const moves = yield* sql<
      { kind: string; amount: string; fee: string; to_address: string | null; signature: string }
    >`
      SELECT kind, amount::text AS amount, fee::text AS fee, to_address, signature FROM balance_moves WHERE account_id = ${id} ORDER BY at, kind DESC`
    return {
      fee,
      unagreed,
      tooSmall,
      spent,
      feeNow,
      customer: yield* solana.customer(wallet.publicKey),
      moves,
      first: first.signature,
      second: second.signature
    }
  }))
  // The Activity: the sweep's deposit, then each withdrawal as a whole, named by the address given, not its USDC account.
  assert.deepEqual(r.moves.map((m) => [m.kind, m.amount, m.fee, m.to_address]), [
    ["deposit", "5000000", "0", null],
    ["withdrawal", "2000000", "230000", to.toBase58()],
    ["withdrawal", "1000000", "0", to.toBase58()]
  ])
  assert.deepEqual(r.moves.slice(1).map((m) => m.signature), [r.first, r.second])
  assert.equal(world.svm.minimumBalanceForRentExemption(165n), RENT)
  assert.equal(r.fee, 230_000, "its rent at $150, rounded up to the cent")
  assert.match(
    r.unagreed,
    /no USDC account yet\. Opening one costs \$0\.23/,
    "refused unless the customer agreed to it"
  )
  assert.match(r.tooSmall, /less than the \$0\.23/)
  assert.equal(
    world.tokens(usdcOf(world, to)),
    1_770_000n + 1_000_000n,
    "the rest arrived; the second withdrawal paid nothing"
  )
  assert.equal(world.tokens(world.payWalletUsdc), 230_000n, "the fee went to the Pay Wallet")
  assert.ok(
    r.spent >= RENT && r.spent < RENT + 100_000n,
    `our fee payer put down the rent and the network fee: ${r.spent}`
  )
  assert.equal(r.feeNow, 0)
  assert.equal(r.customer?.balance, 2n * USDC)
  assert.equal(r.customer?.per_purchase_limit, 50_000_000n, "Spending Limits change as the customer signs")
  // To their own Deposit Address it would only come straight back: refused.
  const self = await run(messageOf(Effect.flatMap(Deposits, (d) => d.withdrawal(id, 1_000_000, id, 0))))
  assert.match(self, /your own Deposit Address/)
  await done()
})

test("our fee payer opens no USDC account a withdrawal didn't pay for: one closed for its rent costs the fee again, or fails the withdrawal", async () => {
  const { world, run, done } = setup()
  const wallet = await approved(run)
  world.give(usdcOf(world, wallet.publicKey), 5n * USDC)
  await run(Effect.flatMap(Deposits, (d) => d.sweep))
  const id = wallet.publicKey.toBase58()
  const friend = Keypair.generate()
  const friendUsdc = usdcOf(world, friend.publicKey)
  const r = await run(Effect.gen(function*() {
    const deposits = yield* Deposits
    const solana = yield* Solana
    const w = yield* deposits.withdrawal(id, 1_000_000, friend.publicKey.toBase58(), 230_000)
    yield* solana.cosign(signAs(wallet, w.transaction), w.token, wallet.publicKey.toBase58())
    // Prepared while the account is open, so with no fee; then closed for its rent before it's sent.
    const late = yield* deposits.withdrawal(id, 1_000_000, friend.publicKey.toBase58(), 0)
    close(world, friend, friendUsdc)
    const before = lamportsOf(world, world.feePayer.publicKey)
    const failed = yield* messageOf(
      solana.cosign(signAs(wallet, late.transaction), late.token, wallet.publicKey.toBase58())
    )
    return {
      failed,
      spent: before - lamportsOf(world, world.feePayer.publicKey),
      feeAgain: yield* deposits.withdrawalFee(id, friend.publicKey.toBase58())
    }
  }))
  assert.ok(r.failed, "the withdrawal failed")
  assert.ok(r.spent < RENT, "no rent was put down")
  assert.equal(world.svm.getAccount(friendUsdc.toBase58() as never).exists, false)
  assert.equal(r.feeAgain, 230_000, "opening it again costs the fee again")
  await done()
})

test("a customer who closed their own USDC account isn't given another at our cost: approving again waits for USDC sent there to open it", async () => {
  const { world, run, done } = setup()
  const wallet = await approved(run)
  const usdc = usdcOf(world, wallet.publicKey)
  close(world, wallet, usdc)
  const refused = await run(
    messageOf(Effect.flatMap(Deposits, (d) => d.approval(wallet.publicKey.toBase58(), "normal")))
  )
  assert.match(refused, /USDC account was closed\. Send USDC there/)
  // Someone sends USDC there, opening it at their cost: approving again works, and our fee payer opens nothing.
  world.send(
    [createAssociatedTokenAccountIdempotentInstruction(world.owner.publicKey, usdc, wallet.publicKey, world.mint)],
    [world.owner]
  )
  const before = lamportsOf(world, world.feePayer.publicKey)
  const status = await run(Effect.gen(function*() {
    const deposits = yield* Deposits
    const a = yield* deposits.approval(wallet.publicKey.toBase58(), "normal")
    yield* (yield* Solana).cosign(signAs(wallet, a.transaction), a.token, wallet.publicKey.toBase58())
    return yield* deposits.status(wallet.publicKey.toBase58())
  }))
  assert.equal(status.approved, true)
  assert.ok(before - lamportsOf(world, world.feePayer.publicKey) < RENT, "only the network fee")
  await done()
})

test("the sweep has the deposit webhook watch each approved Deposit Address's USDC account, once; a change Alchemy refused is tried again", async () => {
  let refuse = true
  const { world, watching, run, done } = setup(
    {},
    () => refuse ? Effect.fail(new WatchlistUnavailable({ message: "401" })) : Effect.void
  )
  try {
    const wallet = await approved(run)
    // Signed in, with a USDC account someone else opened, but never approved: nothing there can be moved, so nothing
    // to watch.
    const stranger = Keypair.generate()
    await run(Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql`INSERT INTO known_accounts (account_id) VALUES (${stranger.publicKey.toBase58()})`
    ))
    const strangerUsdc = usdcOf(world, stranger.publicKey)
    world.send(
      [createAssociatedTokenAccountIdempotentInstruction(
        world.owner.publicKey,
        strangerUsdc,
        stranger.publicKey,
        world.mint
      )],
      [world.owner]
    )
    world.give(strangerUsdc, 2n * USDC)
    const usdc = usdcOf(world, wallet.publicKey).toBase58()
    const sweep = () => run(Effect.flatMap(Deposits, (d) => d.sweep))
    await sweep()
    // The sweep the server starts with may have asked too.
    assert.ok(watching.length > 0 && watching.every((w) => w.length === 1 && w[0] === usdc), "only the approved one")
    refuse = false
    const refused = watching.length
    await sweep()
    await sweep()
    assert.deepEqual(watching.slice(refused), [[usdc]], "tried again, then left alone once it went through")
    const other = await approved(run)
    await sweep()
    assert.deepEqual(watching.slice(refused + 1), [[usdcOf(world, other.publicKey).toBase58()]], "only the new one")
  } finally {
    await done()
  }
})

/** Alchemy's webhook API, faked at fetch: each change of the list, with the token it came with. */
const fakeAlchemy = (status = 200) => {
  const changes: Array<{ url: string; method: string; token: string | null; body: any }> = []
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    changes.push({
      url: request.url,
      method: request.method,
      token: request.headers.get("x-alchemy-token"),
      body: await request.json()
    })
    return status === 200 ? Response.json({}) : new Response("Unauthorized", { status })
  }) as typeof globalThis.fetch
  return { fetch, changes }
}
const watchlistWith = (env: Record<string, string>, alchemy: ReturnType<typeof fakeAlchemy>) =>
  Effect.runPromise(
    Layer.build(Watchlist.layer.pipe(
      Layer.provide(Layer.succeed(FetchHttpClient.Fetch, alchemy.fetch)),
      Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })))
    )).pipe(Effect.map((ctx) => Context.get(ctx, Watchlist)), Effect.scoped)
  )
const ALCHEMY = { ALCHEMY_WEBHOOK_ID: "wh_1", ALCHEMY_AUTH_TOKEN: "team-token", ALCHEMY_WEBHOOK_SIGNING_KEY: "key" }

test("the watchlist adds addresses to the webhook 500 at a time, with the team's token, and removes none", async () => {
  const alchemy = fakeAlchemy()
  const watchlist = await watchlistWith(ALCHEMY, alchemy)
  const addresses = Array.from({ length: 1001 }, () => Keypair.generate().publicKey.toBase58())
  await Effect.runPromise(watchlist.add(addresses))
  assert.deepEqual(
    alchemy.changes.map((c) => [c.method, c.url, c.token, c.body.webhook_id, c.body.addresses_to_remove]),
    [
      ["PATCH", "https://dashboard.alchemy.com/api/update-webhook-addresses", "team-token", "wh_1", []],
      ["PATCH", "https://dashboard.alchemy.com/api/update-webhook-addresses", "team-token", "wh_1", []],
      ["PATCH", "https://dashboard.alchemy.com/api/update-webhook-addresses", "team-token", "wh_1", []]
    ]
  )
  assert.deepEqual(alchemy.changes.flatMap((c) => c.body.addresses_to_add), addresses)
  assert.deepEqual(alchemy.changes.map((c) => c.body.addresses_to_add.length), [500, 500, 1])
})

test("the watchlist fails on a refusal without the token in its message, and watches nothing unless all three settings are set", async () => {
  const refused = fakeAlchemy(401)
  const watchlist = await watchlistWith(ALCHEMY, refused)
  const e = await Effect.runPromise(Effect.flip(watchlist.add(["x"])))
  assert.ok(e instanceof WatchlistUnavailable)
  assert.doesNotMatch(e.message, /team-token/)
  const { ALCHEMY_WEBHOOK_SIGNING_KEY: _, ...noKey } = ALCHEMY
  const { ALCHEMY_AUTH_TOKEN: __, ...noToken } = ALCHEMY
  for (const env of [{}, noKey, noToken]) {
    const alchemy = fakeAlchemy()
    await Effect.runPromise((await watchlistWith(env, alchemy)).add(["x"]))
    assert.deepEqual(alchemy.changes, [], `nothing sent with only ${Object.keys(env).join(", ") || "nothing"}`)
  }
})

test("the webhook route sweeps soon on a delivery signed with our key, and refuses any other", async () => {
  let nudged = 0
  const deposits = Layer.succeed(
    Deposits,
    { nudge: Effect.sync(() => void nudged++) } as unknown as Deposits["Service"]
  )
  const { handler, dispose } = HttpRouter.toWebHandler(
    DepositsWebhook.pipe(
      Layer.provide([deposits, NodeHttpServer.layerHttpServices]),
      Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { ALCHEMY_WEBHOOK_SIGNING_KEY: "key" } })))
    ),
    { disableLogger: true }
  )
  try {
    const body = JSON.stringify({ webhookId: "wh_1", type: "ADDRESS_ACTIVITY", event: {} })
    const post = (signature: string) =>
      handler(
        new Request("http://api/webhooks/deposits", {
          method: "POST",
          body,
          headers: { "x-alchemy-signature": signature }
        })
      )
    const signed = createHmac("sha256", "key").update(body).digest("hex")
    assert.equal((await post(signed)).status, 200)
    assert.equal((await post(createHmac("sha256", "not-key").update(body).digest("hex"))).status, 401)
    assert.equal((await post("")).status, 401)
    assert.equal(nudged, 1, "only the signed one")
  } finally {
    await dispose()
  }
})
