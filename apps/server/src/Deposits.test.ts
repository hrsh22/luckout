import { getAssociatedTokenAddressSync } from "@solana/spl-token"
import { Keypair, type PublicKey, Transaction } from "@solana/web3.js"
import { Effect, Layer, ManagedRuntime } from "effect"
import { SqlClient } from "effect/sql"
import assert from "node:assert/strict"
import { test } from "node:test"
import { Alerts } from "./Alerts.ts"
import { DbMemory } from "./Db.ts"
import { Deposits } from "./Deposits.ts"
import { Solana } from "./Solana.ts"
import { solanaLayer, solanaWorld } from "./testing.ts"

const USDC = 1_000_000n

/** `env`: server settings over the test world's own. */
const setup = (env: Record<string, string> = {}) => {
  const world = solanaWorld()
  const told: Array<[string, string]> = []
  const alerted: Array<string> = []
  const alerts = Layer.succeed(Alerts, Alerts.of({ admin: (t) => Effect.sync(() => void alerted.push(t)), customer: (a, t) => Effect.sync(() => (told.push([a, t]), true)) }))
  const solana = solanaLayer({ ...world, env: { ...world.env, ...env } })
  // One database and one Deposits for the whole test, as in the server.
  const runtime = ManagedRuntime.make(Deposits.layer.pipe(Layer.provideMerge(Layer.mergeAll(solana, DbMemory, alerts))))
  const run = <A, E>(f: Effect.Effect<A, E, Deposits | Solana | SqlClient.SqlClient>) => runtime.runPromise(f)
  return { world, told, alerted, run, done: () => runtime.dispose() }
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

const usdcOf = (world: ReturnType<typeof solanaWorld>, wallet: PublicKey) => getAssociatedTokenAddressSync(world.mint, wallet)

test("the one-time approval opens the customer's account and makes the Vault's authority their delegate; we pay for it", async () => {
  const { world, run, done } = setup()
  const wallet = await approved(run)
  const { customer, status } = await run(Effect.gen(function*() {
    return { customer: yield* (yield* Solana).customer(wallet.publicKey), status: yield* (yield* Deposits).status(wallet.publicKey.toBase58()) }
  }))
  assert.deepEqual(customer?.default_mode, { kind: "Lucky", fields: [1] }, "opened on the Default Mode they chose")
  assert.deepEqual(status, { address: wallet.publicKey.toBase58(), approved: true, waiting: 0 })
  const [account, stranger] = await run(Effect.gen(function*() {
    const deposits = yield* Deposits
    return [yield* deposits.account(wallet.publicKey.toBase58()), yield* deposits.account(Keypair.generate().publicKey.toBase58())]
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
    const flip = (e: Effect.Effect<unknown, { readonly message: string }>) => Effect.map(Effect.flip(e), (x) => x.message)
    return [
      yield* flip(solana.cosign(a.transaction, a.token, wallet.publicKey.toBase58())),
      yield* flip(solana.cosign(signAs(wallet, a.transaction), b.token, wallet.publicKey.toBase58())),
      yield* flip(solana.cosign("junk", a.token, wallet.publicKey.toBase58()))
    ]
  }))
  assert.match(errors[0]!, /isn't signed by its customer/)
  assert.match(errors[1]!, /isn't the one we prepared/)
  assert.match(errors[2]!, /isn't a transaction/)
  assert.equal(world.svm.getAccount(usdcOf(world, wallet.publicKey).toBase58() as never).exists, false, "nothing was sent")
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
    const flip = (e: Effect.Effect<unknown, { readonly message: string }>) => Effect.map(Effect.flip(e), (x) => x.message)
    const limits = (key: Keypair, n: bigint, account = key.publicKey.toBase58()) =>
      Effect.flatMap(deposits.limits(key.publicKey.toBase58(), n, 2n ** 64n - 1n), (l) => solana.cosign(signAs(key, l.transaction), l.token, account))
    // Sent from another account's session: refused, and not counted against either.
    const notYours = yield* flip(limits(wallet, 7n, otherId))
    yield* limits(wallet, 2n)
    yield* limits(wallet, 3n)
    const over = yield* flip(limits(wallet, 4n))
    // The other account's day is its own.
    yield* limits(other, 5n)
    return { notYours, over, mine: yield* solana.customer(wallet.publicKey), theirs: yield* solana.customer(other.publicKey) }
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
  assert.deepEqual(alerted.filter((t) => t.includes(wallet.publicKey.toBase58())).map((t) => /replaced/.test(t)), [true], "the admin hears once")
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
  assert.match(about()[0]!, /keep failing/)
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

test("a withdrawal goes to any Solana address, its USDC account opened for it; Spending Limits change only as the customer signs", async () => {
  const { world, run, done } = setup()
  const wallet = await approved(run)
  world.give(usdcOf(world, wallet.publicKey), 5n * USDC)
  await run(Effect.flatMap(Deposits, (d) => d.sweep))
  const friend = Keypair.generate().publicKey
  const customer = await run(Effect.gen(function*() {
    const deposits = yield* Deposits
    const solana = yield* Solana
    const w = yield* deposits.withdrawal(wallet.publicKey.toBase58(), 2_000_000, friend.toBase58())
    yield* solana.cosign(signAs(wallet, w.transaction), w.token, wallet.publicKey.toBase58())
    const l = yield* deposits.limits(wallet.publicKey.toBase58(), 50_000_000n, 2n ** 64n - 1n)
    yield* solana.cosign(signAs(wallet, l.transaction), l.token, wallet.publicKey.toBase58())
    return yield* solana.customer(wallet.publicKey)
  }))
  assert.equal(world.tokens(usdcOf(world, friend)), 2n * USDC)
  assert.equal(customer?.balance, 3n * USDC)
  assert.equal(customer?.per_purchase_limit, 50_000_000n)
  // To their own Deposit Address it would only come straight back: refused.
  const self = await run(Effect.flip(Effect.flatMap(Deposits, (d) => d.withdrawal(wallet.publicKey.toBase58(), 1_000_000, wallet.publicKey.toBase58()))))
  assert.match(self.message, /your own Deposit Address/)
  await done()
})
