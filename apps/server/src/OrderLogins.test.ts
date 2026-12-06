import { OrderLoginSettings } from "@luckout/api"
import { Effect, Exit, Schema } from "effect"
import { TestClock } from "effect/testing"
import assert from "node:assert/strict"
import { test } from "node:test"
import { DbMemory } from "./Db.ts"
import { DEFAULT_ORDER_LOGINS, OrderLogins } from "./OrderLogins.ts"
import { fakeGuestClient, orderLoginsWith } from "./testing.ts"

/** Runs `f` on the real OrderLogins, its logins from a faked order client, its alerts into `said`, on a test clock. */
const run = <A, E>(
  f: (l: OrderLogins["Service"]) => Effect.Effect<A, E>,
  guest = fakeGuestClient(),
  said: Array<string> = []
) =>
  Effect.runPromise(
    OrderLogins.use(f).pipe(
      Effect.provide(orderLoginsWith(guest, said)),
      Effect.provide(DbMemory),
      Effect.provide(TestClock.layer())
    )
  )
const times = <A, E>(n: number, f: () => Effect.Effect<A, E>) => Effect.forEach(Array.from({ length: n }), f)

test("each customer gets a login of their own, stopping at their minute, and only so many new ones an hour", async () => {
  const r = await run((l) =>
    Effect.gen(function*() {
      yield* l.save({ ...DEFAULT_ORDER_LOGINS, newPerCustomerHour: 2 }, "admin")
      const alice = yield* times(DEFAULT_ORDER_LOGINS.perCustomer, () => l.login("alice"))
      const overMinute = yield* l.login("alice")
      const bob = yield* l.login("bob")
      // Bitrefill stops taking Alice's login twice: one new one, then none until the hour is over.
      l.drop("alice")
      yield* TestClock.adjust("61 seconds")
      const second = yield* l.login("alice")
      l.drop("alice")
      const third = yield* l.login("alice")
      yield* TestClock.adjust("1 hour")
      const later = yield* l.login("alice")
      return { alice, overMinute, bob, second, third, later, stats: (yield* l.view).stats }
    })
  )
  assert.ok(r.alice.every((t) => t === "customer-login-1"))
  assert.equal(r.overMinute, undefined, "past their minute: the shared guest login")
  assert.equal(r.bob, "customer-login-2")
  assert.equal(r.second, "customer-login-3")
  assert.equal(r.third, undefined, "two new logins an hour for one customer")
  assert.equal(r.later, "customer-login-4")
  assert.equal(r.stats.newLastHour, 1)
})

test("three failed order logins in a row pause new ones and tell the admins once; an admin's change ends the pause", async () => {
  let down = true
  const said: Array<string> = []
  const r = await run(
    (l) =>
      Effect.gen(function*() {
        const failed = yield* Effect.forEach(["a", "b", "c"], (a) => l.login(a))
        down = false
        const paused = yield* l.login("d")
        const stats = (yield* l.view).stats
        yield* l.save({ ...DEFAULT_ORDER_LOGINS, perCustomer: 12 }, "8gaYAu")
        const resumed = yield* l.login("d")
        return { failed, paused, stats, resumed }
      }),
    fakeGuestClient(undefined, { fail: () => down }),
    said
  )
  assert.deepEqual(r.failed, [undefined, undefined, undefined])
  assert.equal(r.paused, undefined)
  assert.ok(r.stats.pausedUntil !== undefined)
  assert.equal(r.stats.failedLastHour, 3)
  assert.equal(r.resumed, "customer-login-1")
  assert.equal(said.length, 2)
  assert.match(
    said[0]!,
    /^Bitrefill order logins paused: .*3 order logins in a row, so I make no new ones for 10 minutes\. Orders use the shared guest login/
  )
  assert.equal(said[1], "Bitrefill order logins changed: 8gaYAu changed per customer 24 → 12.")
})

test("turned off, every order goes to the shared guest login; the settings outlive a restart", async () => {
  const r = await Effect.runPromise(
    Effect.gen(function*() {
      yield* OrderLogins.use((l) => l.save({ ...DEFAULT_ORDER_LOGINS, enabled: false, sharedPolls: 12 }, "admin"))
        .pipe(Effect.provide(orderLoginsWith()))
      return yield* OrderLogins.use((l) => Effect.map(l.login("alice"), (token) => ({ token, settings: l.settings() })))
        .pipe(Effect.provide(orderLoginsWith()))
    }).pipe(Effect.provide(DbMemory))
  )
  assert.equal(r.token, undefined)
  assert.equal(r.settings.sharedPolls, 12)
})

test("order settings that could pass Bitrefill's 30 are refused", () => {
  const ok = (s: unknown) => Exit.isSuccess(Schema.decodeUnknownExit(OrderLoginSettings)(s))
  assert.ok(ok(DEFAULT_ORDER_LOGINS))
  assert.ok(!ok({ ...DEFAULT_ORDER_LOGINS, perCustomer: 29 }))
  assert.ok(!ok({ ...DEFAULT_ORDER_LOGINS, sharedPolls: 26 }), "the shared login keeps 5 for orders")
  assert.ok(!ok({ ...DEFAULT_ORDER_LOGINS, idleMinutes: 4 }), "a card can take minutes to arrive")
  assert.ok(!ok({ ...DEFAULT_ORDER_LOGINS, maxKept: 1.5 }))
})
