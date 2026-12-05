import { LookupSettings } from "@luckout/api"
import { Effect, Exit, Schema } from "effect"
import { TestClock } from "effect/testing"
import assert from "node:assert/strict"
import { test } from "node:test"
import { DbMemory } from "./Db.ts"
import { DEFAULT_LOOKUPS, Lookups, PURCHASE_LOOKUPS, type Visitor } from "./Lookups.ts"
import { fakePriceClient, lookupsWith } from "./testing.ts"

/** Runs `f` on the real Lookups, its logins from `price`, its alerts into `said`, on a test clock. */
const run = <A, E>(
  f: (l: Lookups["Service"]) => Effect.Effect<A, E>,
  price = fakePriceClient(),
  said: Array<string> = []
) =>
  Effect.runPromise(
    Lookups.use(f).pipe(
      Effect.provide(lookupsWith(price, said)),
      Effect.provide(DbMemory),
      Effect.provide(TestClock.layer())
    )
  )

const browser = (id: string, ip = "198.51.100.7"): Visitor => ({ key: `browser:${id}`, ip })
const times = <A, E>(n: number, f: () => Effect.Effect<A, E>) => Effect.forEach(Array.from({ length: n }), f)

test("each visitor gets a login of their own, made once and kept while they use it", async () => {
  const price = fakePriceClient()
  const r = await run((l) =>
    Effect.gen(function*() {
      const a1 = yield* l.login(browser("a"), false)
      const a2 = yield* l.login(browser("a"), false)
      const b = yield* l.login(browser("b"), false)
      const telegram = yield* l.login({ key: "account:9xQ" }, false)
      return { a1, a2, b, telegram, stats: (yield* l.view).stats }
    }), price)
  assert.equal(r.a1, "visitor-login-1")
  assert.equal(r.a2, "visitor-login-1", "the same login, not a new one")
  assert.equal(r.b, "visitor-login-2")
  assert.equal(r.telegram, "visitor-login-3")
  assert.equal(price.made.count, 3)
  assert.equal(r.stats.active, 3)
  assert.equal(r.stats.newLastMinute, 3)
  assert.equal(r.stats.ownLastHour, 4)
})

test("a visitor's login stops at their minute while browsing, their purchase may take it to 28, and a minute later it's free again", async () => {
  const r = await run((l) =>
    Effect.gen(function*() {
      const v = browser("a")
      const browsed = yield* times(DEFAULT_LOOKUPS.perVisitor, () => l.login(v, false))
      const overBrowsing = yield* l.login(v, false)
      const bought = yield* times(PURCHASE_LOOKUPS - DEFAULT_LOOKUPS.perVisitor, () => l.login(v, true))
      const overBuying = yield* l.login(v, true)
      yield* TestClock.adjust("61 seconds")
      const later = yield* l.login(v, false)
      return { browsed, overBrowsing, bought, overBuying, later }
    })
  )
  assert.ok(r.browsed.every((t) => t === "visitor-login-1"))
  assert.equal(r.overBrowsing, undefined, "browsing is past its 20: the shared allowance answers")
  assert.ok(r.bought.every((t) => t === "visitor-login-1"), "a purchase still gets the visitor's own login")
  assert.equal(r.overBuying, undefined, "never past 28 of Bitrefill's 30")
  assert.equal(r.later, "visitor-login-1")
})

test("new logins are capped per IP, in a minute and an hour, and for everyone together", async () => {
  const price = fakePriceClient()
  const r = await run((l) =>
    Effect.gen(function*() {
      yield* l.save({ ...DEFAULT_LOOKUPS, newPerIpMinute: 2, newPerIpHour: 3, newPerMinute: 4 }, "admin")
      const ip = "203.0.113.5"
      const first = yield* Effect.forEach(["a", "b", "c"], (id) => l.login(browser(id, ip), false))
      yield* TestClock.adjust("61 seconds")
      const c = yield* l.login(browser("c", ip), false)
      const d = yield* l.login(browser("d", ip), false)
      // Everyone's minute: c above, then three more from other IPs and Telegram (no IP), and the fifth is refused.
      const others = yield* Effect.forEach(
        [browser("e", "203.0.113.6"), browser("f", "203.0.113.7"), { key: "account:9xQ" }, browser("g", "203.0.113.8")],
        (v) => l.login(v, false)
      )
      return { first, c, d, others }
    }), price)
  assert.deepEqual(r.first, ["visitor-login-1", "visitor-login-2", undefined], "two a minute from one IP")
  assert.equal(r.c, "visitor-login-3", "the next minute, one more")
  assert.equal(r.d, undefined, "three an hour from one IP")
  assert.deepEqual(r.others, ["visitor-login-4", "visitor-login-5", "visitor-login-6", undefined])
  assert.equal(price.made.count, 6)
})

test("a login unused for idleMinutes goes, and past maxKept the one unused longest goes", async () => {
  const price = fakePriceClient()
  const r = await run((l) =>
    Effect.gen(function*() {
      yield* l.save({ ...DEFAULT_LOOKUPS, idleMinutes: 1, maxKept: 100, newPerMinute: 600 }, "admin")
      const before = yield* l.login(browser("a"), false)
      yield* TestClock.adjust("2 minutes")
      const after = yield* l.login(browser("a"), false)
      // 101 Telegram customers (no IP cap): the first is let go for the last.
      yield* Effect.forEach(Array.from({ length: 101 }, (_, i) => i), (i) => l.login({ key: `account:${i}` }, false))
      const kept = (yield* l.view).stats.active
      const first = yield* l.login({ key: "account:0" }, false)
      return { before, after, kept, first }
    }), price)
  assert.equal(r.before, "visitor-login-1")
  assert.equal(r.after, "visitor-login-2", "the idle one went; a new one is made")
  assert.equal(r.kept, 100)
  assert.equal(r.first, "visitor-login-104", "the first of the 101 was let go, so it gets a new one")
})

test("three failed logins in a row stop new ones for pauseMinutes and tell the admins once; logins already made still work", async () => {
  let down = false
  const price = fakePriceClient({ fail: () => down })
  const said: Array<string> = []
  const r = await run(
    (l) =>
      Effect.gen(function*() {
        const kept = yield* l.login(browser("a"), false)
        down = true
        const failed = yield* Effect.forEach(["b", "c", "d"], (id) => l.login(browser(id), false))
        const askedThen = price.made.asked
        const paused = yield* l.login(browser("e"), false)
        const askedPaused = price.made.asked
        const stillKept = yield* l.login(browser("a"), false)
        const stats = (yield* l.view).stats
        yield* TestClock.adjust("10 minutes")
        const again = yield* l.login(browser("e"), false)
        yield* TestClock.adjust("10 minutes")
        down = false
        const back = yield* l.login(browser("f"), false)
        return { kept, failed, askedThen, paused, askedPaused, stillKept, stats, again, back }
      }),
    price,
    said
  )
  assert.equal(r.kept, "visitor-login-1")
  assert.deepEqual(r.failed, [undefined, undefined, undefined])
  assert.equal(r.paused, undefined)
  assert.equal(r.askedPaused, r.askedThen, "paused: Bitrefill isn't even asked")
  assert.equal(r.stillKept, "visitor-login-1")
  assert.equal(r.stats.failedLastHour, 3)
  assert.ok(r.stats.pausedUntil !== undefined)
  assert.equal(r.again, undefined, "one try after the pause; failing again pauses again")
  assert.equal(r.back, "visitor-login-2")
  assert.equal(said.length, 1, "told once for the whole run of failures")
  assert.match(said[0]!, /3 price logins in a row .*no new ones for 10 min/)
})

test("turned off, every lookup goes to the shared allowance, and the admins hear what changed", async () => {
  const said: Array<string> = []
  const r = await run(
    (l) =>
      Effect.gen(function*() {
        const saved = yield* l.save({ ...DEFAULT_LOOKUPS, enabled: false, perVisitor: 12 }, "8gaYAu")
        const off = yield* l.login(browser("a"), false)
        return { saved, off }
      }),
    fakePriceClient(),
    said
  )
  assert.equal(r.off, undefined)
  assert.equal(r.saved.settings.enabled, false)
  assert.deepEqual(r.saved.defaults, DEFAULT_LOOKUPS)
  assert.deepEqual(said, ["8gaYAu changed Bitrefill price lookups: enabled true → false, perVisitor 20 → 12"])
})

test("settings are kept in the database: a restart starts with the admins' numbers", async () => {
  const r = await Effect.runPromise(
    Effect.gen(function*() {
      yield* Lookups.use((l) => l.save({ ...DEFAULT_LOOKUPS, perVisitor: 7 }, "admin")).pipe(
        Effect.provide(lookupsWith())
      )
      return yield* Lookups.use((l) => Effect.succeed(l.settings())).pipe(Effect.provide(lookupsWith()))
    }).pipe(Effect.provide(DbMemory))
  )
  assert.equal(r.perVisitor, 7)
})

test("a browser getting its cookie keeps the login it used under it, and its requests at once share one new login", async () => {
  const price = fakePriceClient({ slow: true })
  const r = await run((l) =>
    Effect.gen(function*() {
      const first: Visitor = { key: "ip:198.51.100.7", ip: "198.51.100.7", newId: "Xb9" }
      const together = yield* Effect.all([l.login(first, false), l.login(first, false)], { concurrency: "unbounded" })
      const withCookie = yield* l.login(browser("Xb9"), false)
      return { together, used: first.used, withCookie }
    }), price)
  assert.deepEqual(r.together, ["visitor-login-1", "visitor-login-1"])
  assert.equal(r.used, true, "the answer gives the browser its cookie")
  assert.equal(r.withCookie, "visitor-login-1", "no second login for the same browser")
  assert.equal(price.made.count, 1)
})

test("settings that could pass Bitrefill's 30 or make no sense are refused", () => {
  const ok = (s: unknown) => Exit.isSuccess(Schema.decodeUnknownExit(LookupSettings)(s))
  assert.ok(ok(DEFAULT_LOOKUPS))
  assert.ok(!ok({ ...DEFAULT_LOOKUPS, perVisitor: 29 }), "past 28 a visitor's purchase would have nothing spare")
  assert.ok(!ok({ ...DEFAULT_LOOKUPS, shared: { ...DEFAULT_LOOKUPS.shared, purchase: 25 } }), "25 + 3 unknown is 28")
  assert.ok(
    !ok({ ...DEFAULT_LOOKUPS, shared: { ...DEFAULT_LOOKUPS.shared, browse: 25 } }),
    "browsing over a purchase's"
  )
  assert.ok(!ok({ ...DEFAULT_LOOKUPS, shared: { ...DEFAULT_LOOKUPS.shared, firstView: 16 } }))
  assert.ok(!ok({ ...DEFAULT_LOOKUPS, newPerIpHour: 4 }), "an hour can't allow fewer than a minute")
  assert.ok(!ok({ ...DEFAULT_LOOKUPS, perVisitor: 2.5 }))
})
