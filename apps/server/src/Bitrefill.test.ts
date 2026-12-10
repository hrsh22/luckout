import { Config, ConfigProvider, Context, Effect, Layer, Option, Schedule } from "effect"
import { FetchHttpClient } from "effect/http"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import assert from "node:assert/strict"
import { test } from "node:test"
import {
  Bitrefill,
  flag,
  guestPollGap,
  limitWait,
  isTestMerchant,
  matchOrders,
  nextGuestPoll,
  NO_SUCH_VOUCHER,
  ORDER_LIMIT,
  orderRoom,
  paymentSeen,
  pickPopular,
  popularBrands,
  readableText,
  refundWord,
  regionsFor,
  usdToMicro
} from "./Bitrefill.ts"
import { DbMemory } from "./Db.ts"
import { GuestClient } from "./GuestClient.ts"
import { DEFAULT_ORDER_LOGINS, OrderLogins } from "./OrderLogins.ts"
import { CurrentVisitor, DEFAULT_LOOKUPS, Lookups, type Visitor } from "./Lookups.ts"
import { alertsInto, fakeGuestClient, fakePriceClient, lookupsWith, orderLoginsWith } from "./testing.ts"

/**
 * Bitrefill's layer, with a guest client exactly when the env names one; its login is faked, so nothing real is
 * registered. Visitors' logins come from a faked price client: with no visitor in hand, every lookup is the shared one.
 * Customers' own logins are the faked client's "customer-login-N"; with no customer named, orders use "guest-login".
 */
const bitrefillLayer = Layer.unwrap(
  Effect.map(
    Config.option(Config.String("BITREFILL_CLIENT_ID")),
    (id) => {
      const guest = fakeGuestClient(Option.isSome(id) ? [{ id: id.value, secret: "secret", expiresAt: 0 }] : [])
      return Bitrefill.layer.pipe(
        Layer.provide(Layer.succeed(GuestClient, guest)),
        Layer.provide(lookupsWith()),
        Layer.provide(orderLoginsWith(guest))
      )
    }
  )
)
/** Bitrefill's layer on our real GuestClient, for a test of its login: the env must keep it from renewing (an expiry of 0). */
const withRealLogin = Bitrefill.layer.pipe(
  Layer.provide(OrderLogins.layer.pipe(Layer.provide(alertsInto()))),
  Layer.provide(GuestClient.layer.pipe(Layer.provide(alertsInto()))),
  Layer.provide(lookupsWith())
)

test("USD strings convert to micro-USDC exactly", () => {
  assert.equal(usdToMicro("5.53"), 5_530_000)
  assert.equal(usdToMicro("110"), 110_000_000)
  assert.equal(usdToMicro("0.000001"), 1)
  assert.throws(() => usdToMicro("1e3"))
})

test("Bitrefill's 15 orders are counted over a rolling 24 hours, and the next one fits when the oldest ages out", () => {
  const H = 60 * 60 * 1000
  const now = Date.parse("2026-11-13T16:20:00Z")
  // Fourteen in the last day, one older than a day: room for one more.
  const day = Array.from({ length: 14 }, (_, i) => now - 20 * H + i * H)
  assert.deepEqual(orderRoom([now - 25 * H, ...day], 0, now), { used: 14, reopensAt: undefined })
  // The fifteenth (here, one admitted but not yet placed) fills it until the oldest is 24 hours old.
  assert.deepEqual(orderRoom(day, 1, now), { used: 15, reopensAt: day[0]! + 24 * H })
  // Over by two (say, an order placed elsewhere): the second-oldest has to age out too. Order of the list doesn't matter.
  assert.deepEqual(orderRoom([...day].reverse(), 2, now), { used: 16, reopensAt: day[1]! + 24 * H })
  // Bitrefill's refusal, over REST (testnet) or as an MCP tool error.
  assert.ok(
    ORDER_LIMIT.test(`HTTP 400 {"error_code":"purchase_limit_reached"}`) && ORDER_LIMIT.test("Purchase limit reached")
  )
})

// Live calls, only when asked for (pnpm --filter @luckout/server test:live). Test products are free; real
// ones are only priced, never bought.
const live = {
  skip: !(process.env.LIVE_TESTS && process.env.BITREFILL_API_KEY) &&
    "set LIVE_TESTS=1 with BITREFILL_API_KEY to call Bitrefill"
}
const run = <A, E>(
  f: (b: Bitrefill["Service"]) => Effect.Effect<A, E>,
  env: Record<string, string> = {},
  layer = bitrefillLayer
) =>
  Effect.runPromise(
    Bitrefill.use(f).pipe(
      Effect.provide(layer),
      Effect.provide(DbMemory),
      // The client otherwise keeps the first fetch it saw; tests swap in their own fakes.
      Effect.provideService(FetchHttpClient.Fetch, (input, init) => globalThis.fetch(input, init)),
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { ...(process.env as Record<string, string>), ...env } }))
      )
    )
  )

// Bitrefill caps free test deliveries per account (they began failing after ~15 on 7 Nov), so this one is opt-in.
const liveBuy = { skip: !process.env.BITREFILL_LIVE_BUY && "set BITREFILL_LIVE_BUY=1 to spend a free test delivery" }
test("test card is delivered with Redemption Data", liveBuy, async () => {
  const d = await run((b) =>
    Effect.flatMap(
      b.order([{ id: "test-gift-card-code", value: "10" }]),
      (o) =>
        o._tag === "Ordered"
          ? b.delivery(o.invoiceId, undefined, [{ id: "test-gift-card-code", value: "10" }])
          : Effect.die("reason" in o ? o.reason : o._tag)
    )
  ).then((r) => r.cards)
  assert.equal(d[0]!._tag, "Delivered")
  assert.ok(d[0]!._tag === "Delivered" && typeof d[0]!.redemption.code === "string")
})

test("real vouchers are priced in USD from Bitrefill, and amounts under $0.50 aren't for sale", live, async () => {
  // Real products are only priced on mainnet.
  const v = await run((b) => b.voucher("swiggy-money-india"), { SOLANA_CLUSTER: "mainnet" })
  const p500 = v.packages.find((p) => p.value === "500")
  // ₹500 is about $5.5; a sats-derived or face-value price would be far off.
  assert.ok(p500 && p500.priceMicroUsdc > 4_000_000 && p500.priceMicroUsdc < 8_000_000, String(p500?.priceMicroUsdc))
  assert.ok(v.packages.every((p) => p.priceMicroUsdc >= 500_000), "the contract refuses purchases under 0.5 USDC")
  assert.ok(
    v.tooSmall?.every((p) => p.priceMicroUsdc < 500_000) ?? true,
    "only amounts under the minimum are listed as too small"
  )
  assert.ok(v.packages.some((p) => p.value === "50"), "₹50 (about $0.56) is for sale")
})

test("on testnet only test cards are offered or priced", live, async () => {
  const found = await run((b) => b.search("gift card"), { SOLANA_CLUSTER: "localnet" })
  assert.ok(found.length > 0 && found.every((v) => v.id.startsWith("test-")), JSON.stringify(found.map((v) => v.id)))
  await assert.rejects(
    run((b) => b.voucher("swiggy-money-india"), { SOLANA_CLUSTER: "localnet" }),
    (e: { message?: string }) => /only Bitrefill's test cards/.test(e.message ?? "")
  )
})

test("test vouchers are priced at face value", live, async () => {
  const v = await run((b) => b.voucher("test-gift-card-code"))
  assert.equal(v.packages.find((p) => p.value === "10")?.priceMicroUsdc, 10_000_000)
})

// Bitrefill's answers to an order, faked: a refusal refunds the customer, so only an answer that means
// "nothing was created" may count as one. Anything else stays unknown, for the reconciler.
test("a refusal from Bitrefill is a definite Refused; an answer we don't recognise stays unknown", async () => {
  const realFetch = globalThis.fetch
  let answer: () => Response = () => new Response("", { status: 500 })
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input instanceof Request ? input.url : input)
    // Only the MCP endpoint is under test; anything else the layer fetches gets an empty catalog page.
    return url.endsWith("/mcp") ? answer() : Response.json({ meta: {}, data: [] })
  }) as typeof fetch
  const toolError = (error: string, code: string) =>
    new Response(
      `data: ${JSON.stringify({ result: { isError: true, content: [{ text: JSON.stringify({ error, code }) }] } })}\n`,
      {
        status: 200,
        headers: { "content-type": "text/event-stream" }
      }
    )
  // No guest client (an empty value counts as unset), so the order goes out with the API key.
  const env = { SOLANA_CLUSTER: "mainnet", BITREFILL_API_KEY: "test-key", BITREFILL_CLIENT_ID: "" }
  const order = () => run((b) => b.order([{ id: "swiggy-money-india", value: "999999" }]), env)
  try {
    answer = () => new Response(JSON.stringify({ error: "Unknown package" }), { status: 400 })
    assert.equal((await order())._tag, "Refused", "an HTTP 4xx: the tool never ran")
    answer = () => toolError("Unknown package", "INVALID_INPUT")
    assert.equal((await order())._tag, "Refused", "a tool error that means nothing was created")
    answer = () => toolError("Could not confirm payment", "PAYMENT_UNCERTAIN")
    await assert.rejects(
      order(),
      (e: { message?: string }) => /Bitrefill request failed/.test(e.message ?? ""),
      "unknown: never refunded on a guess"
    )
  } finally {
    globalThis.fetch = realFetch
  }
})

test("junk ids spend no lookups, and browsing can never use up the ones a purchase needs", async () => {
  const looked: Array<string> = []
  const realFetch = globalThis.fetch
  // Bitrefill's MCP endpoint, faked: every product costs $10.
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const body = typeof init?.body === "string" ? init.body : new TextDecoder().decode(init?.body as Uint8Array)
    const id: string = JSON.parse(body).params.arguments.product_id
    looked.push(id)
    const product = {
      id,
      name: id,
      country_code: "US",
      currency: "USD",
      packages: [{ package_value: "10", payment_price: "10.00", payment_currency: "USD" }]
    }
    return new Response(`data: ${JSON.stringify({ result: { content: [{ text: JSON.stringify(product) }] } })}\n`, {
      status: 200,
      headers: { "content-type": "text/event-stream" }
    })
  }) as typeof fetch
  try {
    const r = await run((b) =>
      Effect.gen(function*() {
        const junk = yield* b.voucher("../admin").pipe(Effect.flip)
        // Browsing (catalog pages, quotes) uses its share of the minute's lookups...
        for (let i = 0; i < 16; i++) yield* b.voucher(`card-${i}`)
        const busy = yield* b.voucher("amazon-us").pipe(Effect.flip)
        // ...and a purchase still gets its price, even for the id browsing was just refused.
        const bought = yield* b.voucher("amazon-us", { purchase: true })
        // That price is then cached for browsing too.
        const browsed = yield* b.voucher("amazon-us")
        const underscored = yield* b.voucher("papa-john_s-usa", { purchase: true })
        const capitals = yield* b.voucher("eMAG-bulgaria", { purchase: true })
        return { junk, busy, bought, browsed, underscored, capitals }
      }), { SOLANA_CLUSTER: "mainnet", BITREFILL_API_KEY: "test-key" })
    assert.match(r.junk.message, /No such voucher/)
    assert.equal(r.underscored.id, "papa-john_s-usa", "Bitrefill's own ids can hold an underscore")
    assert.equal(r.capitals.id, "eMAG-bulgaria", "and capitals")
    assert.match(r.busy.message, /busy/)
    assert.equal(r.bought.packages[0]?.priceMicroUsdc, 10_000_000)
    assert.equal(r.browsed.id, "amazon-us")
    assert.equal(
      looked.length,
      19,
      "sixteen for browsing, one for each purchase, none for the junk id or the cached price"
    )
  } finally {
    globalThis.fetch = realFetch
  }
})

test("a visitor's lookups go on their own login, never the shared allowance; visitors asking for one card at once share one lookup; with no login to spare, the shared allowance answers", async () => {
  const asked: Array<{ id: string; login: string }> = []
  let refused = ""
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input))
    // The catalog copy can't be read: every card counts as listed until the first one.
    if (url.pathname !== "/mcp") return new Response("", { status: 500 })
    const login = (new Headers(init?.headers).get("authorization") ?? "").replace("Bearer ", "")
    const body = typeof init?.body === "string" ? init.body : new TextDecoder().decode(init?.body as Uint8Array)
    const id: string = JSON.parse(body).params.arguments.product_id
    asked.push({ id, login })
    if (login === refused) return new Response("", { status: 401 })
    // Slow enough that two visitors asking at once overlap.
    await new Promise((r) => setTimeout(r, 15))
    const product = {
      id,
      name: id,
      country_code: "US",
      currency: "USD",
      packages: [{ package_value: "10", payment_price: "10.00", payment_currency: "USD" }]
    }
    return new Response(`data: ${JSON.stringify({ result: { content: [{ text: JSON.stringify(product) }] } })}\n`, {
      status: 200
    })
  }) as typeof fetch
  const as = (v: Visitor) => Effect.provideService(CurrentVisitor, v)
  const visitor = (id: string): Visitor => ({ key: `browser:${id}`, ip: `198.51.100.${id.charCodeAt(0)}` })
  const since = (from: number) => asked.slice(from).map((a) => `${a.id} ${a.login}`)
  try {
    const r = await Effect.runPromise(
      Effect.gen(function*() {
        const b = yield* Bitrefill
        const lookups = yield* Lookups
        const a = visitor("a")
        yield* b.voucher("card-1").pipe(as(a))
        const first = since(0)
        let n = asked.length
        // Two visitors on the same card at once: one lookup, on the first one's login.
        yield* Effect.all([b.voucher("card-2").pipe(as(visitor("b"))), b.voucher("card-2").pipe(as(visitor("c")))], {
          concurrency: "unbounded"
        })
        const together = since(n)
        // Nineteen more for a: its 20 a minute, none from the shared allowance, which still has all 16 for others.
        n = asked.length
        for (let i = 3; i <= 21; i++) yield* b.voucher(`card-${i}`).pipe(as(a))
        const ownMinute = new Set(since(n).map((x) => x.split(" ")[1]))
        n = asked.length
        yield* b.voucher("card-22").pipe(as(a))
        const pastMinute = since(n)
        n = asked.length
        yield* b.voucher("card-23")
        const server = since(n)
        // A login Bitrefill stops taking is dropped: that lookup goes to the shared allowance, the next gets a new login.
        refused = "visitor-login-3"
        n = asked.length
        yield* b.voucher("card-30").pipe(as(visitor("d")))
        yield* b.voucher("card-31").pipe(as(visitor("d")))
        const dropped = since(n)
        n = asked.length
        yield* b.voucher("card-40", { purchase: true }).pipe(as(visitor("e")))
        const purchase = since(n)
        yield* lookups.save({ ...DEFAULT_LOOKUPS, enabled: false }, "admin")
        n = asked.length
        yield* b.voucher("card-50").pipe(as(visitor("e")))
        const off = since(n)
        return {
          first,
          together,
          ownMinute,
          pastMinute,
          server,
          dropped,
          purchase,
          off,
          stats: (yield* lookups.view).stats
        }
      }).pipe(
        Effect.provide(
          Bitrefill.layer.pipe(
            Layer.provideMerge(lookupsWith()),
            Layer.provide(orderLoginsWith()),
            Layer.provide(Layer.succeed(GuestClient, fakeGuestClient()))
          )
        ),
        Effect.provide(DbMemory),
        Effect.provideService(FetchHttpClient.Fetch, (input, init) => globalThis.fetch(input, init)),
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({ env: { SOLANA_CLUSTER: "mainnet", BITREFILL_API_KEY: "test-key" } })
          )
        )
      )
    )
    assert.deepEqual(r.first, ["card-1 visitor-login-1"])
    assert.deepEqual(r.together, ["card-2 visitor-login-2"], "one lookup for both, and c needed no login of its own")
    assert.deepEqual([...r.ownMinute], ["visitor-login-1"])
    assert.deepEqual(r.pastMinute, ["card-22 test-key"], "past its 20, the shared allowance")
    assert.deepEqual(r.server, ["card-23 test-key"], "the server's own lookups are the shared allowance's")
    assert.deepEqual(r.dropped, ["card-30 visitor-login-3", "card-30 test-key", "card-31 visitor-login-4"])
    assert.deepEqual(r.purchase, ["card-40 visitor-login-5"])
    assert.deepEqual(r.off, ["card-50 test-key"])
    assert.equal(r.stats.sharedLastHour, 2, "a's 21st, and e once turned off")
  } finally {
    globalThis.fetch = realFetch
  }
})

// Bitrefill's REST catalog, faked: each request is recorded, and `pages` says what each `start` returns.
const fakeCatalog = (pages: Record<number, ReadonlyArray<object>>) => {
  const asked: Array<{ url: URL; at: number }> = []
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (input: unknown) => {
    const url = new URL(String(input instanceof Request ? input.url : input))
    asked.push({ url, at: Date.now() })
    return Response.json({ meta: {}, data: pages[Number(url.searchParams.get("start"))] ?? [] })
  }) as typeof fetch
  return { asked, restore: () => void (globalThis.fetch = realFetch) }
}
const mainnetKey = ConfigProvider.layer(
  ConfigProvider.fromEnv({ env: { SOLANA_CLUSTER: "mainnet", BITREFILL_API_KEY: "test-key" } })
)
/** A Bitrefill layer on `db`'s database, once its catalog copy is there (the first one is copied in the background). */
const loaded = Effect.gen(function*() {
  const b = Context.get(yield* Layer.build(bitrefillLayer), Bitrefill)
  yield* b.browse({}).pipe(Effect.retry({ schedule: Schedule.spaced("50 millis"), times: 100 }))
  return b
})

test("browsing and card listings are answered from our catalog copy: only cards we can deliver, filtered by what the customer chose, with no call to Bitrefill", async () => {
  const product = (i: number, extra: Record<string, unknown> = {}) => ({
    id: `card-${i}`,
    name: `Card ${i}`,
    country_code: "IN",
    country_name: "India",
    currency: "INR",
    categories: ["games"],
    recipient_type: "none",
    in_stock: true,
    ...extra
  })
  // A full page of 50 (2 top-ups needing a phone number, 1 out of stock, 1 worldwide card), then a last short one.
  const fake = fakeCatalog({
    0: Array.from(
      { length: 50 },
      (_, i) =>
        product(
          i,
          i < 2
            ? { recipient_type: "phone_number" }
            : i === 2
            ? { in_stock: false }
            : i === 40
            ? { country_code: "XI", country_name: "International" }
            : {}
        )
    ),
    50: [
      product(100),
      product(101, { country_code: "US", country_name: "USA" }),
      product(102, {
        packages: [{ value: "10000", price: 186086 }, { value: "50", price: 931 }, { value: "Dinner for One" }]
      }),
      product(103, { categories: ["food"] })
    ]
  })
  try {
    const r = await Effect.runPromise(
      Effect.gen(function*() {
        const first = yield* Effect.scoped(Effect.gen(function*() {
          const b = yield* loaded
          const copied = fake.asked.length
          const first = yield* b.browse({ country: "IN", category: "games" })
          const second = yield* b.browse({ country: "IN", category: "games", start: first.next })
          const food = yield* b.browse({ country: "IN", category: "food" })
          const us = yield* b.browse({ country: "US" })
          // What the sitemap and a card's page read.
          const ids = yield* b.listings()
          const listed = yield* b.listing("card-102")
          const outOfStock = yield* b.listing("card-2")
          const unknown = yield* b.listing("no-such-card")
          return {
            copied,
            first,
            second,
            food,
            us,
            ids,
            listed,
            outOfStock,
            unknown,
            browsed: fake.asked.length - copied
          }
        }))
        // A restart begins with the saved copy, even while Bitrefill doesn't answer.
        fake.restore()
        globalThis.fetch = (async () => new Response("", { status: 500 })) as typeof fetch
        const restarted = yield* Effect.scoped(
          Effect.flatMap(Layer.build(bitrefillLayer), (ctx) => Context.get(ctx, Bitrefill).browse({ country: "IN" }))
        )
        return { ...first, restarted }
      }).pipe(
        Effect.provide(DbMemory),
        Effect.provideService(FetchHttpClient.Fetch, (input, init) => globalThis.fetch(input, init)),
        Effect.provide(mainnetKey)
      )
    )
    assert.equal(r.copied, 2, "the copy: two pages")
    const [page0, page50] = fake.asked.map((a) => a.url)
    assert.equal(page0!.pathname, "/v2/products")
    assert.ok(!/\b(pin|refill|data)\b/.test(page0!.searchParams.get("category") ?? ""), "never phone credit")
    assert.equal(page50!.searchParams.get("start"), "50")
    assert.ok(
      fake.asked[1]!.at - fake.asked[0]!.at >= 1_400,
      "the copy's pages are spaced, under Bitrefill's 60 a minute"
    )
    assert.equal(r.browsed, 0, "browsing and listings ask Bitrefill nothing")
    assert.equal(r.ids.length, 51, "every card the copy keeps: 47 of the first page and the 4 after")
    assert.ok(r.ids.includes("card-101") && !r.ids.includes("card-2"), "nothing out of stock")
    assert.deepEqual(
      { ...r.listed },
      {
        id: "card-102",
        name: "Card 102",
        countryCode: "IN",
        countryName: "India",
        currency: "INR",
        faceValues: { min: 50, max: 10_000 }
      }
    )
    assert.equal(r.outOfStock, undefined, "a card the copy left out isn't listed")
    assert.equal(r.unknown, undefined)
    // 47 of the first 50, then card-100 and card-102: 49 in India's games, 48 a page.
    assert.equal(r.first.items.length, 48)
    assert.ok(
      !r.first.items.some((v) => ["card-0", "card-1", "card-2"].includes(v.id)),
      "no top-ups, nothing out of stock"
    )
    assert.equal(
      r.first.items.find((v) => v.id === "card-40")?.countryCode,
      "XI",
      "worldwide cards show with a country's own"
    )
    assert.equal(r.first.next, 48)
    assert.deepEqual(r.second.items.map((v) => v.id), ["card-102"])
    assert.deepEqual(
      r.second.items[0]?.faceValues,
      { min: 50, max: 10_000 },
      "a tile's amounts, from the copy; a named one has no number"
    )
    assert.equal(r.first.items[0]?.faceValues, undefined, "no packages, no amounts")
    assert.equal(r.second.next, undefined)
    assert.deepEqual(r.food.items.map((v) => v.id), ["card-103"])
    assert.deepEqual(r.us.items.map((v) => v.id), ["card-40", "card-101"])
    assert.deepEqual(regionsFor("DE"), ["DE", "EU", "XI"], "an EU member also gets Europe-wide cards")
    assert.equal(r.restarted.items.length, 48)
  } finally {
    fake.restore()
  }
})

test("search is answered from the copy too: every word typed, in any order, brands that start with it first", async () => {
  const card = (id: string, name: string, base_name: string, country_code: string, country_name: string) => ({
    id,
    name,
    base_name,
    country_code,
    country_name,
    currency: "USD",
    categories: ["shopping"],
    recipient_type: "none",
    in_stock: true
  })
  const fake = fakeCatalog({
    0: [
      card("prime-video-india", "Prime Video by Amazon India", "Prime Video by Amazon", "IN", "India"),
      card("amazon-india", "Amazon.in", "Amazon", "IN", "India"),
      card("amazon-germany", "Amazon.de", "Amazon", "DE", "Germany"),
      card("cafe-coffee-day-india", "Café Coffee Day", "Café Coffee Day", "IN", "India"),
      card("swiggy-money-india", "Swiggy Money India", "Swiggy Money", "IN", "India")
    ]
  })
  try {
    const r = await Effect.runPromise(
      Effect.scoped(Effect.gen(function*() {
        const b = yield* loaded
        const ids = (q: string) => b.search(q).pipe(Effect.map((vs) => vs.map((v) => v.id)))
        return {
          amazon: yield* ids("amazon"),
          india: yield* ids("india amazon"),
          dotted: yield* ids("amazon.de"),
          accent: yield* ids("cafe"),
          partial: yield* ids("swig"),
          none: yield* ids("zzz"),
          blank: yield* ids("  "),
          asked: fake.asked.length
        }
      })).pipe(
        Effect.provide(DbMemory),
        Effect.provideService(FetchHttpClient.Fetch, (input, init) => globalThis.fetch(input, init)),
        Effect.provide(mainnetKey)
      )
    )
    assert.deepEqual(
      r.amazon,
      ["amazon-india", "amazon-germany", "prime-video-india"],
      "Amazon's own cards before one that only mentions it"
    )
    assert.deepEqual(r.india, ["amazon-india", "prime-video-india"], "a country's name counts, in any order")
    assert.deepEqual(r.dotted, ["amazon-germany"])
    assert.deepEqual(r.accent, ["cafe-coffee-day-india"])
    assert.deepEqual(r.partial, ["swiggy-money-india"])
    assert.deepEqual([r.none, r.blank], [[], []])
    assert.equal(r.asked, 1, "only the copy asked Bitrefill")
  } finally {
    fake.restore()
  }
})

test("the catalog copy: a page turned away for Bitrefill's limit is asked again after the wait it gave, never at once; a restart keeps a copy under 12 hours old", async () => {
  const product = (i: number) => ({
    id: `card-${i}`,
    name: `Card ${i}`,
    country_code: "IN",
    country_name: "India",
    currency: "INR",
    categories: ["games"],
    recipient_type: "none",
    in_stock: true
  })
  const asked: Array<{ start: string; at: number }> = []
  let refuse = 1
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (input: unknown) => {
    const url = new URL(String(input instanceof Request ? input.url : input))
    const start = url.searchParams.get("start") ?? ""
    asked.push({ start, at: Date.now() })
    if (start === "50" && refuse-- > 0) {
      return new Response("rate_limit_reached", {
        status: 429,
        headers: { "retry-after": "1", "ratelimit-policy": "120;w=60" }
      })
    }
    return Response.json({
      meta: {},
      data: start === "0" ? Array.from({ length: 50 }, (_, i) => product(i)) : [product(100)]
    })
  }) as typeof fetch
  const started = Effect.flatMap(Layer.build(bitrefillLayer), () => Effect.sleep("300 millis"))
  try {
    const r = await Effect.runPromise(
      Effect.gen(function*() {
        // The first start, nothing saved: copied at once.
        yield* Effect.scoped(
          Effect.flatMap(Layer.build(bitrefillLayer), (ctx) =>
            Context.get(ctx, Bitrefill).browse({}).pipe(
              Effect.retry({ schedule: Schedule.spaced("50 millis"), times: 200 })
            ))
        )
        const first = [...asked]
        // A restart (a deploy) with that copy: Bitrefill isn't asked.
        asked.length = 0
        yield* Effect.scoped(started)
        const fresh = asked.length
        // A restart with a copy 13 hours old: copied at once.
        const sql = yield* SqlClient.SqlClient
        yield* sql`UPDATE settings SET updated_at = now() - interval '13 hours' WHERE key = 'catalog'`
        yield* Effect.scoped(started)
        return { first, fresh, old: asked.length }
      }).pipe(
        Effect.provide(DbMemory),
        Effect.provideService(FetchHttpClient.Fetch, (input, init) => globalThis.fetch(input, init)),
        Effect.provide(mainnetKey)
      )
    )
    assert.deepEqual(r.first.map((a) => a.start), ["0", "50", "50"], "the same page again, once")
    assert.ok(
      r.first[2]!.at - r.first[1]!.at >= 950,
      `after the second it asked for: ${r.first[2]!.at - r.first[1]!.at} ms`
    )
    assert.equal(r.fresh, 0, "a deploy doesn't copy the catalog again")
    assert.ok(r.old >= 1, "a copy 12 hours old is copied again at once")
  } finally {
    globalThis.fetch = realFetch
  }
})

test("a 429's wait: Retry-After in seconds or as a date, else until its window resets, else a minute; a second to an hour", () => {
  const now = Date.parse("2026-12-05T10:00:00Z")
  assert.equal(limitWait({ "retry-after": "30" }, now), 30_000)
  assert.equal(limitWait({ "retry-after": "Sat, 05 Dec 2026 10:02:00 GMT" }, now), 120_000)
  assert.equal(limitWait({ "ratelimit-reset": "45" }, now), 45_000)
  assert.equal(limitWait({}, now), 60_000)
  assert.equal(limitWait({ "retry-after": "0" }, now), 1_000)
  assert.equal(limitWait({ "retry-after": "86400" }, now), 3_600_000)
})

test("before the first copy, browsing, search and listings say the shop is loading, not that nothing matched", async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = (async () => new Response("", { status: 500 })) as typeof fetch
  try {
    const r = await run((b) =>
      Effect.all([
        Effect.flip(b.browse({})),
        Effect.flip(b.search("amazon")),
        Effect.flip(b.listings()),
        Effect.flip(b.listing("amazon-us"))
      ]), {
      SOLANA_CLUSTER: "mainnet",
      BITREFILL_API_KEY: "test-key"
    })
    assert.ok(r.every((e) => /still loading/.test(e.message)), r.map((e) => e.message).join(" | "))
  } finally {
    globalThis.fetch = realFetch
  }
})

test("popular cards: the brands people know, one each, from the visitor's own country first", () => {
  const card = (id: string, base_name: string, country_code: string, categories = ["games"]) => ({
    id,
    name: id,
    base_name,
    country_code,
    categories
  })
  const brands = popularBrands([
    card("applebees-usa", "Applebee's", "US", ["restaurants"]),
    card("steamrex-denmark", "Steamrex", "DK"),
    card("uber-aed-international", "Uber Rides Voucher United Arab Emirates", "XI", ["travel"]),
    card("amazon-prime-india", "Amazon Prime Subscription", "IN", ["streaming"]),
    card("netflix-eu", "Netflix Europe", "EU", ["streaming"]),
    card("netflix-germany", "Netflix", "DE", ["streaming"]),
    card("steam-usa", "Steam", "US"),
    card("steam-india", "Steam", "IN"),
    card("roblox-usa", "Roblox USD", "XI"),
    card("flipkart-india", "Flipkart", "IN", ["online-marketplaces"]),
    card("swiggy-money-india", "Swiggy Money", "IN", ["food"]),
    card("apple-united-kingdom", "Apple", "GB", ["entertainment"]),
    card("itunes-india", "App Store & iTunes", "IN", ["entertainment"])
  ])
  const ids = (country?: string, category?: "games") => pickPopular(brands, country, category).map((p) => p.id)

  // Look-alikes, subscriptions and Uber's vouchers in dirhams aren't the brands people mean.
  assert.deepEqual(
    ids("IN"),
    ["swiggy-money-india", "flipkart-india", "steam-india", "itunes-india", "roblox-usa"],
    "India's own favourites lead, then the brands known everywhere, then worldwide"
  )
  assert.deepEqual(ids("US"), ["steam-usa", "roblox-usa"])
  assert.deepEqual(ids("FR"), ["netflix-eu", "roblox-usa"], "an EU member gets Europe-wide cards")
  assert.deepEqual(ids("DE"), ["netflix-germany", "roblox-usa"], "a country's own card beats the Europe-wide one")
  assert.deepEqual(ids("IN", "games"), ["steam-india", "roblox-usa"], "a category narrows it")
  assert.deepEqual(ids(), ["roblox-usa"], "no country: worldwide cards only")
  const many = popularBrands(Array.from({ length: 30 }, (_, i) => card(`steam-${i}`, "Steam", "XI")))
  assert.deepEqual(pickPopular(many, "US").map((p) => p.id), ["steam-0"], "one card per brand")
  assert.deepEqual(pickPopular(many, "IN").map((p) => p.id), ["steam-0"], "a local favourite missing changes nothing")
})

test("Bitrefill's own test merchants are never listed or sold; a real brand named Test isn't one of them", () => {
  const card = (id: string, name: string, country_code: string) => ({ id, name, country_code })
  assert.ok(isTestMerchant(card("delos-syldavia", "Delos-Test Vouchers X0!", "KN")))
  assert.ok(isTestMerchant(card("health-check-syldavia", "Health check test product", "KN")))
  assert.ok(isTestMerchant(card("affiliate-tester", "Affiliate Tester", "KN")))
  assert.ok(!isTestMerchant(card("test-kitchen-philippines", "Test Kitchen Philippines", "PH")))
  assert.ok(!isTestMerchant(card("amazon-us", "Amazon", "US")))
})

test("a card's brand colour from Bitrefill is passed on only when it is a hex colour; anything else is dropped", async () => {
  const colours = [
    "#1A2B3C",
    "#fff",
    "#11223344",
    "url(https://tracker.example/pixel.png)",
    "red",
    "#12345",
    "#1A2B3C;background-image:url(//tracker.example)"
  ]
  const realFetch = globalThis.fetch
  // Bitrefill's REST catalog, faked: one card per colour, each with a logo.
  globalThis.fetch = (async () =>
    Response.json({
      meta: {},
      data: colours.map((logo_background, i) => ({
        id: `card-${i}`,
        name: `Card ${i}`,
        country_code: "US",
        currency: "USD",
        recipient_type: "none",
        in_stock: true,
        image: "logos/card",
        logo_background
      }))
    })) as typeof fetch
  try {
    // Searched once the copy (here, the one page) is in.
    const found = await run(
      (b) => b.search("card").pipe(Effect.retry({ schedule: Schedule.spaced("50 millis"), times: 100 })),
      { SOLANA_CLUSTER: "mainnet", BITREFILL_API_KEY: "test-key" }
    )
    assert.deepEqual(found.map((v) => v.background), [
      "#1A2B3C",
      "#fff",
      "#11223344",
      undefined,
      undefined,
      undefined,
      undefined
    ])
    assert.ok(found.every((v) => v.image === "logos/card"), "the logo itself is kept")
  } finally {
    globalThis.fetch = realFetch
  }
})

test("a logo colour saved before the check existed is dropped when the server starts", async () => {
  const logo = await Effect.runPromise(
    Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient
      const card = (id: string, image: string, logo_background: string) => ({
        id,
        name: id,
        country_code: "US",
        currency: "USD",
        image,
        logo_background
      })
      const saved = [
        card("card-1", "logos/one", "url(https://tracker.example/pixel.png)"),
        card("card-2", "logos/two", "#0A0B0C")
      ]
      yield* sql`INSERT INTO settings (key, value, updated_by) VALUES ('catalog', ${
        JSON.stringify(saved)
      }::jsonb, 'server')`
      // Testnet never copies the catalog, so what `logo` answers is exactly what was saved.
      const b = Context.get(yield* Layer.build(bitrefillLayer), Bitrefill)
      return [b.logo("card-1"), b.logo("card-2")]
    }).pipe(
      Effect.scoped,
      Effect.provide(DbMemory),
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { SOLANA_CLUSTER: "localnet" } })))
    )
  )
  assert.deepEqual(logo, [{ image: "logos/one" }, { image: "logos/two", background: "#0A0B0C" }])
})

// Guest checkout (ADR-0012), with Bitrefill faked: the guest login, then whatever `tool` answers each MCP call.
const guestEnv = {
  SOLANA_CLUSTER: "mainnet",
  BITREFILL_API_KEY: "test-key",
  BITREFILL_CLIENT_ID: "client",
  BITREFILL_CLIENT_SECRET: "secret"
}
const withGuestBitrefill = async <A>(
  tool: (name: string, args: Record<string, unknown>, login: string) => Response,
  body: () => Promise<A>
) => {
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    if (String(url).endsWith("/oauth/mcp/token")) {
      return Response.json({ access_token: "guest-login", expires_in: 21_600 })
    }
    const sent = typeof init?.body === "string" ? init.body : new TextDecoder().decode(init?.body as Uint8Array)
    const { name, arguments: args } = JSON.parse(sent).params
    return tool(name, args, new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "")
  }) as typeof fetch
  try {
    return await body()
  } finally {
    globalThis.fetch = realFetch
  }
}
const toolResult = (result: unknown) =>
  new Response(`data: ${JSON.stringify({ result: { content: [{ text: JSON.stringify(result) }] } })}\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream" }
  })

test("a guest order Bitrefill rate-limits is an unknown to try again, never a refusal; a real refusal still is one", async () => {
  let status = 429
  const r = await withGuestBitrefill(
    () => new Response("Too Many Requests", { status }),
    () =>
      run((b) =>
        Effect.gen(function*() {
          const limited = yield* b.order([{ id: "amazon-us", value: "10" }], {
            email: "alice@example.com",
            account: "alice"
          }).pipe(
            Effect.flip
          )
          status = 400
          return {
            limited,
            refused: yield* b.order([{ id: "amazon-us", value: "10" }], {
              email: "alice@example.com",
              account: "alice"
            })
          }
        }), guestEnv)
  )
  assert.equal(r.limited._tag, "BitrefillUnavailable")
  assert.match(r.limited.message, /rate limiting/)
  assert.equal(r.refused._tag, "Refused")
})

test("a customer's guest order goes on their own login; past their minute, or turned off, on the shared guest login", async () => {
  const sentOn: Array<string> = []
  const guest = fakeGuestClient()
  const r = await withGuestBitrefill(
    (name, _args, login) => {
      assert.equal(name, "buy-products")
      sentOn.push(login)
      return toolResult({
        response: {
          invoice_id: `inv-${sentOn.length}`,
          invoice_access_token: "t",
          payment_info: {
            address: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
            altBasePrice: 1,
            contractAddress: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
          }
        }
      })
    },
    () =>
      Effect.runPromise(
        Effect.gen(function*() {
          const b = yield* Bitrefill
          const logins = yield* OrderLogins
          const card = [{ id: "amazon-us", value: "10" }]
          const alice = { email: "alice@example.com", account: "alice" }
          yield* b.order(card, alice)
          yield* b.order(card, { email: "bob@example.com", account: "bob" })
          yield* logins.save({ ...DEFAULT_ORDER_LOGINS, perCustomer: 2 }, "admin")
          yield* b.order(card, alice)
          const third = yield* b.order(card, alice)
          yield* logins.save({ ...DEFAULT_ORDER_LOGINS, enabled: false }, "admin")
          yield* b.order(card, { email: "bob@example.com", account: "bob" })
          return { third, stats: (yield* logins.view).stats }
        }).pipe(
          Effect.provide(
            Bitrefill.layer.pipe(
              Layer.provideMerge(orderLoginsWith(guest)),
              Layer.provide(lookupsWith()),
              Layer.provide(Layer.succeed(GuestClient, guest))
            )
          ),
          Effect.provide(DbMemory),
          Effect.provideService(FetchHttpClient.Fetch, (input, init) => globalThis.fetch(input, init)),
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: guestEnv })))
        )
      )
  )
  assert.equal(r.third._tag, "Invoiced", "the shared guest login places it just the same")
  assert.deepEqual(sentOn, ["customer-login-1", "customer-login-2", "customer-login-1", "guest-login", "guest-login"])
  assert.equal(r.stats.ownLastHour, 3)
  assert.equal(r.stats.sharedLastHour, 2)
})

test("Bitrefill's HTML keeps its shape as lines: titles, numbered steps, nested items; links name their site", () => {
  assert.equal(
    readableText(
      '<p><strong>On the app:</strong></p><ol><li><span>Open it</span></li><li>Enter:<ul><li>Card number</li><li>PIN</li></ul></li><li>Tap &ldquo;Add&#8221; &amp; done&#x2026; &bogus;</li></ol><span>&nbsp;</span><p><strong>On the website:</strong></p><ol><li>Go to <a href="http://example.com">example.com</a></li></ol>'
    ),
    "# On the app\n1. Open it\n2. Enter:\n  - Card number\n  - PIN\n3. Tap “Add” & done… &bogus;\n# On the website\n1. Go to example.com"
  )
  assert.equal(
    readableText(
      'Validity:<br>12 months.\n<br>1. Open the app.<br>2) Add it.<p>Start <a href="https://store.example.com/redeem">here</a>, or see https://www.example.org/terms</p><script>alert(1)</script>'
    ),
    "# Validity\n12 months.\n1. Open the app.\n2. Add it.\nStart here (store.example.com), or see example.org\nalert(1)"
  )
})

test("a card's page gets Bitrefill's pitch, steps, terms and rating", async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const id: string = JSON.parse(String(init?.body)).params.arguments.product_id
    const product = {
      id,
      name: id,
      country_code: "IN",
      currency: "INR",
      packages: [
        { package_value: "500", payment_price: "5.60", payment_currency: "USD" },
        { package_value: "50", payment_price: "0.56", payment_currency: "USD" },
        { package_value: "10", payment_price: "0.11", payment_currency: "USD" }
      ],
      subtitles: "Order meals.",
      instructions: "1. Open the app.<br>2. Add the voucher.",
      termsConditions: "Validity:<br>12 months.",
      ratings: { rating_value: 5, rating_count: 132, review_count: 59 }
    }
    return new Response(`data: ${JSON.stringify({ result: { content: [{ text: JSON.stringify(product) }] } })}\n`, {
      status: 200,
      headers: { "content-type": "text/event-stream" }
    })
  }) as typeof fetch
  try {
    const [swiggy, other] = await run((b) => Effect.all([b.voucher("swiggy-money-india"), b.voucher("other-card")]), {
      SOLANA_CLUSTER: "mainnet",
      BITREFILL_API_KEY: "test-key"
    })
    assert.equal(swiggy.subtitle, "Order meals.")
    assert.equal(swiggy.howToRedeem, "1. Open the app.\n2. Add the voucher.")
    assert.equal(swiggy.terms, "# Validity\n12 months.")
    assert.deepEqual(swiggy.rating, { value: 5, count: 132 })
    assert.deepEqual(swiggy.packages.map((p) => p.value), ["50", "500"], "smallest first, whatever Bitrefill's order")
    assert.deepEqual(swiggy.tooSmall?.map((p) => p.value), ["10"])
    assert.equal(other.name, "other-card")
  } finally {
    globalThis.fetch = realFetch
  }
})

test("prices on pages and in quotes: fresh while lookups are free, the last one we had when they're used up; made-up ids answer 404 for 3 a minute, then busy", async () => {
  const looked: Array<string> = []
  let price = "10.00"
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input))
    // The catalog copy can't be read, so it stays as saved below.
    if (url.pathname !== "/mcp") return new Response("", { status: 500 })
    const id: string = JSON.parse(String(init?.body)).params.arguments.product_id
    looked.push(id)
    // Bitrefill's words for a product it doesn't have.
    if (id.startsWith("made-up")) {
      return new Response(
        `data: ${
          JSON.stringify({ result: { isError: true, content: [{ text: `Product '${id}' was not found.` }] } })
        }\n`,
        { status: 200 }
      )
    }
    return toolResult({
      id,
      name: id,
      country_code: "US",
      currency: "USD",
      packages: [{ package_value: "10", payment_price: price, payment_currency: "USD" }]
    })
  }) as typeof fetch
  const cards = Array.from({ length: 16 }, (_, i) => `card-${i}`)
  try {
    const r = await Effect.runPromise(
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        const copy = ["amazon-us", "phone-pin", ...cards].map((id) => ({
          id,
          name: id,
          country_code: "US",
          currency: "USD"
        }))
        yield* sql`INSERT INTO settings (key, value, updated_by) VALUES ('catalog', ${
          JSON.stringify(copy)
        }::jsonb, 'server')`
        const b = Context.get(yield* Layer.build(bitrefillLayer), Bitrefill)
        const usd = (v: { packages: ReadonlyArray<{ priceMicroUsdc: number }> }) => v.packages[0]?.priceMicroUsdc
        // The card's page; a quote (what the customer confirms) asks without options, as Purchases does; then Buy.
        const page = (id: string) => b.voucher(id, { page: true }).pipe(Effect.map(usd))
        const quote = (id: string) => b.voucher(id).pipe(Effect.map(usd))
        const buy = (id: string) => b.voucher(id, { purchase: true }).pipe(Effect.map(usd))
        const refused = (id: string) => b.voucher(id, { page: true }).pipe(Effect.flip, Effect.map((e) => e.message))

        // Minute 0.
        const first = yield* page("amazon-us")
        // Made-up ids: Bitrefill is asked about 3 a minute, from their own budget (404); the rest are busy, unasked.
        const madeUp = yield* Effect.forEach([0, 1, 2, 3, 4], (i) => refused(`made-up-${i}`))
        const pin = yield* page("phone-pin")
        // So browsing still has all 16 of its lookups: amazon-us, phone-pin and fourteen more.
        for (const id of cards.slice(0, 14)) yield* page(id)
        // A card never priced can't be shown without a lookup...
        const cold = yield* refused("card-14")
        // ...but a purchase still gets its price: browsing can't use the last 8. A price from this minute is reused.
        const bought = yield* buy("card-14")
        yield* buy("card-0")
        yield* quote("amazon-us")
        const lookedFirst = [...looked]

        // Five minutes on, an ordinary minute, and Bitrefill's price has moved. The page still shows the one we had, with
        // no lookup; a quote and Buy each take one at most a minute old, as before.
        yield* TestClock.adjust("5 minutes")
        price = "10.50"
        const later = yield* page("amazon-us")
        const quoted = yield* quote("amazon-us")
        const repriced = yield* buy("card-0")
        const lookedOrdinary = looked.length

        // Eleven minutes in, a busy minute, and the price has gone up again. Open pages refresh their quotes: once
        // 10 have, the rest show the last price we had instead of failing...
        yield* TestClock.adjust("6 minutes")
        price = "11.00"
        for (const id of cards.slice(1, 11)) yield* quote(id)
        const staleQuote = yield* quote("card-11")
        // ...and so does a page whose price is past its 10 minutes...
        const stalePage = yield* page("phone-pin")
        // ...while a card never priced still loads: 6 of browsing's 16 are kept for first views.
        const firstView = yield* page("card-15")
        // Buy prices it live, and the next quote shows that price.
        const buying = yield* buy("card-11")
        const after = yield* quote("card-11")
        return {
          first,
          madeUp,
          pin,
          cold,
          bought,
          lookedFirst,
          later,
          quoted,
          repriced,
          lookedOrdinary,
          staleQuote,
          stalePage,
          firstView,
          buying,
          after
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(DbMemory),
        Effect.provideService(FetchHttpClient.Fetch, (input, init) => globalThis.fetch(input, init)),
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({ env: { SOLANA_CLUSTER: "mainnet", BITREFILL_API_KEY: "test-key" } })
          )
        ),
        Effect.provide(TestClock.layer())
      )
    )
    assert.equal(r.first, 10_000_000)
    assert.deepEqual(
      r.madeUp.slice(0, 3),
      [NO_SUCH_VOUCHER, NO_SUCH_VOUCHER, NO_SUCH_VOUCHER],
      "Bitrefill doesn't have them: the page answers 404"
    )
    assert.ok(r.madeUp.slice(3).every((m) => /busy/.test(m)), r.madeUp.join(" | "))
    assert.equal(
      r.lookedFirst.filter((id) => id.startsWith("made-up")).length,
      3,
      "made-up ids never cost more than their own 3"
    )
    assert.equal(r.pin, 10_000_000)
    assert.match(r.cold, /busy/)
    assert.equal(r.bought, 10_000_000)
    assert.equal(r.lookedFirst.length, 20, "amazon-us, 3 made-up, phone-pin, 14 cards, the new card's purchase")
    assert.equal(r.later, 10_000_000, "a page shows a price up to 10 minutes old")
    assert.equal(r.quoted, 10_500_000, "a quote takes a price at most a minute old while lookups are free")
    assert.equal(r.repriced, 10_500_000, "so does Buy")
    assert.equal(r.lookedOrdinary, 22)
    assert.equal(r.staleQuote, 10_000_000, "the last price, not an error")
    assert.equal(r.stalePage, 10_000_000)
    assert.equal(r.firstView, 11_000_000)
    assert.equal(r.buying, 11_000_000)
    assert.equal(r.after, 11_000_000)
    assert.equal(looked.length, 22 + 10 + 1 + 1, "the 10 refreshes, the first view, the purchase")
  } finally {
    globalThis.fetch = realFetch
  }
})

test("a mistyped card Bitrefill said it doesn't have answers 404 again unasked, even once the minute's unknown ids are used", async () => {
  const looked: Array<string> = []
  let added = false
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input))
    // The catalog copy can't be read, so it stays as saved below, until Bitrefill adds the card.
    if (url.pathname === "/v2/products") {
      return added
        ? Response.json({
          meta: {},
          data: [{ id: "amazn-us", name: "Amazn", country_code: "US", currency: "USD", recipient_type: "none" }]
        })
        : new Response("", { status: 500 })
    }
    if (url.pathname !== "/mcp") return new Response("", { status: 500 })
    const id: string = JSON.parse(String(init?.body)).params.arguments.product_id
    looked.push(id)
    if (added) {
      return toolResult({
        id,
        name: id,
        country_code: "US",
        currency: "USD",
        packages: [{ package_value: "10", payment_price: "10.00", payment_currency: "USD" }]
      })
    }
    return new Response(
      `data: ${JSON.stringify({ result: { isError: true, content: [{ text: `Product '${id}' was not found.` }] } })}\n`,
      { status: 200 }
    )
  }) as typeof fetch
  try {
    const r = await Effect.runPromise(
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        // Saved 13 hours before the test clock starts, so it's due again at once.
        yield* sql`INSERT INTO settings (key, value, updated_by, updated_at) VALUES ('catalog', ${
          JSON.stringify([{ id: "amazon-us", name: "Amazon", country_code: "US", currency: "USD" }])
        }::jsonb, 'server', to_timestamp(${-13 * 3600}))`
        const b = Context.get(yield* Layer.build(bitrefillLayer), Bitrefill)
        const refused = (id: string) => b.voucher(id, { page: true }).pipe(Effect.flip, Effect.map((e) => e.message))
        const typo = yield* refused("amazn-us")
        yield* refused("made-up-0")
        yield* refused("made-up-1")
        // Past the 5 seconds a failed lookup is kept, still in the minute whose 3 unknown ids are used.
        yield* TestClock.adjust("10 seconds")
        const again = yield* refused("amazn-us")
        const unseen = yield* refused("made-up-2")
        // Remembered for 10 minutes only: Bitrefill may have added it since.
        yield* TestClock.adjust("10 minutes")
        const later = yield* refused("amazn-us")
        // Bitrefill adds it and the next copy (a failed one is tried again 10 minutes on) has it: a card a listing knows is
        // asked about again, memory or not.
        added = true
        yield* TestClock.adjust("10 minutes")
        const listed = yield* b.voucher("amazn-us", { page: true })
        return { typo, again, unseen, later, listed }
      }).pipe(
        Effect.scoped,
        Effect.provide(DbMemory),
        Effect.provideService(FetchHttpClient.Fetch, (input, init) => globalThis.fetch(input, init)),
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({ env: { SOLANA_CLUSTER: "mainnet", BITREFILL_API_KEY: "test-key" } })
          )
        ),
        Effect.provide(TestClock.layer())
      )
    )
    assert.equal(r.typo, NO_SUCH_VOUCHER)
    assert.equal(r.again, NO_SUCH_VOUCHER, "not found, not busy")
    assert.match(
      r.unseen,
      /^Prices are busy.*If you typed its link, check it/,
      "an id never asked about still waits for the next minute, and may be a typo"
    )
    assert.equal(r.later, NO_SUCH_VOUCHER)
    assert.equal(r.listed.id, "amazn-us")
    assert.deepEqual(looked, ["amazn-us", "made-up-0", "made-up-1", "amazn-us", "amazn-us"])
  } finally {
    globalThis.fetch = realFetch
  }
})

test("lookups never pass their budget in any 60 seconds, and Bitrefill's own limit (429) reads as busy, not as a missing card", async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input))
    if (url.pathname !== "/mcp") return new Response("", { status: 500 })
    const id: string = JSON.parse(String(init?.body)).params.arguments.product_id
    if (id === "limited") return new Response("Too Many Requests", { status: 429 })
    return toolResult({
      id,
      name: id,
      country_code: "US",
      currency: "USD",
      packages: [{ package_value: "10", payment_price: "10.00", payment_currency: "USD" }]
    })
  }) as typeof fetch
  try {
    const r = await Effect.runPromise(
      Effect.gen(function*() {
        const b = Context.get(yield* Layer.build(bitrefillLayer), Bitrefill)
        const loads = (ids: ReadonlyArray<string>) =>
          Effect.map(
            Effect.forEach(ids, (id) => Effect.option(b.voucher(id, { page: true }))),
            (got) => got.filter((o) => o._tag === "Some").length
          )
        yield* loads(["card-0"])
        // Browsing's 16 end late in one minute...
        yield* TestClock.adjust("50 seconds")
        const late = yield* loads(Array.from({ length: 15 }, (_, i) => `card-${1 + i}`))
        // ...and the next minute starts 15 seconds on: only card-0's lookup has left the last 60 seconds.
        yield* TestClock.adjust("15 seconds")
        const early = yield* loads(Array.from({ length: 16 }, (_, i) => `card-${16 + i}`))
        // A purchase still has its 8 then, by Bitrefill's count as much as ours.
        const bought = yield* b.voucher("card-40", { purchase: true })
        const limited = yield* b.voucher("limited", { purchase: true }).pipe(Effect.flip)
        return { late, early, bought, limited }
      }).pipe(
        Effect.scoped,
        Effect.provide(DbMemory),
        Effect.provideService(FetchHttpClient.Fetch, (input, init) => globalThis.fetch(input, init)),
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({ env: { SOLANA_CLUSTER: "mainnet", BITREFILL_API_KEY: "test-key" } })
          )
        ),
        Effect.provide(TestClock.layer())
      )
    )
    assert.equal(r.late, 15)
    assert.equal(r.early, 1, "16 within any 60 seconds, not 31")
    assert.equal(r.bought.id, "card-40")
    assert.match(
      r.limited.message,
      /^Prices are busy/,
      "so it isn't counted as a missing card, and Bitrefill's reply isn't shown"
    )
  } finally {
    globalThis.fetch = realFetch
  }
})

test("a guest's cart is one order, every card also emailed to their Checkout Email as a gift", async () => {
  const sent: Array<Record<string, unknown>> = []
  await withGuestBitrefill(
    (_, args) => (sent.push(args), new Response("Bad Request", { status: 400 })),
    () =>
      run(
        (b) =>
          b.order([{ id: "amazon-us", value: "10" }, { id: "swiggy-money-india", value: "50" }], {
            email: "alice+cards@example.com",
            account: "alice"
          }),
        guestEnv
      )
  )
  assert.equal(sent.length, 1, "one invoice for the whole cart")
  assert.equal(sent[0]!.email, "alice+cards@example.com")
  const gift = { recipient_email: "alice+cards@example.com", recipient_name: "alice+cards", sender_name: "Luckout" }
  assert.deepEqual(sent[0]!.cart_items, [
    { product_id: "amazon-us", package_value: "10", gift },
    { product_id: "swiggy-money-india", package_value: "50", gift }
  ])
})

test("each card's code is matched to its own order: by product and amount, in cart order, the same card twice in turn", async () => {
  const cards = [
    { id: "swiggy-money-india", value: "50" },
    { id: "amazon-fresh-india", value: "50" },
    { id: "swiggy-money-india", value: "50" }
  ]
  const order = (id: string, value: string, code?: string, status = "delivered") => ({
    order_id: `o-${code ?? status}`,
    status,
    product: { id, name: id, value, currency: "INR" },
    ...(code ? { redemption_info: { code } } : {})
  })
  // Bitrefill lists them in cart order; here they come back shuffled, and one was refunded.
  const found = await withGuestBitrefill(
    () =>
      toolResult({
        invoice_status: "complete",
        orders: [
          order("amazon-fresh-india", "50", "AMZ"),
          order("swiggy-money-india", "50", "SW1"),
          order("swiggy-money-india", "50", undefined, "refunded")
        ]
      }),
    () => run((b) => Effect.map(b.delivery("inv-1", "token-1", cards), (r) => r.cards), guestEnv)
  )
  assert.deepEqual(found.map((d) => d._tag === "Delivered" ? d.redemption.code : d._tag), ["SW1", "AMZ", "Failed"])
  // An order that names no product (REST) is taken by its place.
  const rest: Array<{ readonly n: number; readonly product?: undefined }> = [{ n: 1 }, { n: 2 }, { n: 3 }]
  assert.deepEqual(matchOrders(cards, rest).map((o) => o?.n), [1, 2, 3])
  // An order for a card nobody asked for is left alone: that card stays pending, for a human.
  assert.deepEqual(matchOrders([{ id: "a", value: "1" }], [{ product: { id: "b", value: "1" } }]), [undefined])
  // A card delivered in an earlier round takes the order it holds first, wherever Bitrefill lists it now, and the
  // other copy is matched among the orders left; one whose order isn't listed takes no other.
  const listed = [
    { order_id: "o-2", product: { id: "swiggy-money-india", value: "50" } },
    { order_id: "o-1", product: { id: "swiggy-money-india", value: "50" } }
  ]
  const sw = { id: "swiggy-money-india", value: "50" }
  assert.deepEqual(matchOrders([{ ...sw, orderId: "o-1" }, sw], listed).map((o) => o?.order_id), ["o-1", "o-2"])
  assert.deepEqual(matchOrders([{ ...sw, orderId: "o-9" }, sw], listed).map((o) => o?.order_id), [undefined, "o-2"])
})

test("an order whose Redemption Data is null doesn't hold up the codes of the rest of its cart", async () => {
  const cards = [{ id: "amazon-us", value: "10" }, { id: "steam-usa", value: "20" }, { id: "netflix-us", value: "25" }]
  const found = await withGuestBitrefill(
    () =>
      toolResult({
        invoice_status: "complete",
        orders: [
          {
            order_id: "o-1",
            status: "delivered",
            product: { id: "amazon-us", value: "10" },
            redemption_info: { code: "AMZ" }
          },
          { order_id: "o-2", status: "refunded", product: { id: "steam-usa", value: "20" }, redemption_info: null },
          {
            order_id: "o-3",
            status: "delivered",
            product: { id: "netflix-us", value: "25" },
            redemption_info: { code: "NFX" }
          }
        ]
      }),
    () => run((b) => Effect.map(b.delivery("inv-1", "token-1", cards), (r) => r.cards), guestEnv)
  )
  assert.deepEqual(found.map((d) => d._tag === "Delivered" ? d.redemption.code : d._tag), ["AMZ", "Failed", "NFX"])
})

test("an invoice's lookup is read for its times, the payment Bitrefill saw, and each order's state, refund and recipient", async () => {
  // As the live guest lookup answers for a paid, delivered invoice (2026-12-01), less what we never read.
  const pay = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"
  const facts = await withGuestBitrefill(
    () =>
      toolResult({
        invoice_id: "inv-1",
        invoice_status: "complete",
        orders_delivery_status: "all_delivered",
        created_time: "2026-11-28T19:49:04.191Z",
        all_orders_delivered_time: "2026-11-28T19:49:09.991Z",
        payment_detected_time: "2026-11-28T19:49:09.791Z",
        payment_confirmed_time: "2026-11-28T19:49:09.891Z",
        detected_payment_info: {
          method: "usdc_solana",
          address: pay,
          currency: "USDC",
          price: "5.53",
          status: "complete",
          incoming_tx_ids: ["sig-1"],
          partial_payment: false
        },
        orders: [{
          order_id: "o-1",
          status: "delivered",
          product: { id: "amazon-us", value: "10" },
          delivered_time: "2026-11-28T19:49:09.991Z",
          refunded: false,
          is_gift: true,
          gift_info: {
            gift_id: "g",
            recipient_email: "alice@example.com",
            recipient_name: "alice",
            sender_name: "Luckout"
          },
          redemption_info: { code: "ABC" }
        }]
      }),
    () => run((b) => b.invoice("inv-1", "token-1"), guestEnv)
  )
  assert.deepEqual(facts, {
    status: "complete",
    created: "2026-11-28T19:49:04.191Z",
    detected: "2026-11-28T19:49:09.791Z",
    confirmed: "2026-11-28T19:49:09.891Z",
    delivered: "2026-11-28T19:49:09.991Z",
    payment: { address: pay, price: "5.53", status: "complete", txIds: ["sig-1"], partial: false },
    orders: [{ status: "delivered", delivered: "2026-11-28T19:49:09.991Z", refunded: false }],
    recipients: ["alice@example.com"]
  })
  assert.equal(paymentSeen(facts, "sig-1"), true)
  assert.equal(paymentSeen(facts, "sig-2"), false)
  assert.equal(paymentSeen({ payment: undefined }, "sig-1"), false, "an unpaid invoice has seen nothing")

  // Bitrefill's word on refunding the failed orders; how it writes a refund is unknown yet, so any yes or no counts.
  assert.deepEqual([true, 1, "true", "Yes", false, 0, "no", "", null, undefined, {}].map(flag), [
    true,
    true,
    true,
    true,
    false,
    false,
    false,
    false,
    undefined,
    undefined,
    undefined
  ])
  const word = (status: string, ...orders: Array<[string, boolean?]>) =>
    refundWord({ status, orders: orders.map(([status, refunded]) => ({ status, refunded })) })
  assert.equal(word("complete", ["delivered", false], ["failed", true]), "yes", "only the failed order counts")
  assert.equal(word("complete", ["failed", true], ["error", false]), "no")
  assert.equal(word("complete", ["failed"]), "unknown")
  assert.equal(word("complete", ["refunded"]), "yes", "an order whose status says so")
  assert.equal(word("complete", ["delivered", false]), "unknown", "nothing failed")
  assert.equal(
    word("error", ["created", true], ["delivered", false]),
    "yes",
    "a failed invoice: every undelivered order"
  )
})

test("a guest invoice is refused unless it asks for USDC on Solana, to a well-formed address, a usable amount", async () => {
  const invoice = (payment: Record<string, unknown>) => () =>
    toolResult({
      response: {
        invoice_id: "inv-1",
        invoice_access_token: "token-1",
        payment_info: {
          address: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
          altBasePrice: 10_000_000,
          contractAddress: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
          ...payment
        }
      }
    })
  const order = (payment: Record<string, unknown>) =>
    withGuestBitrefill(
      invoice(payment),
      () =>
        run(
          (b) => b.order([{ id: "amazon-us", value: "10" }], { email: "alice@example.com", account: "alice" }),
          guestEnv
        )
    )
  assert.deepEqual(await order({}), {
    _tag: "Invoiced",
    invoiceId: "inv-1",
    accessToken: "token-1",
    payTo: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
    amount: 10_000_000
  })
  const refused = async (payment: Record<string, unknown>, why: RegExp) => {
    const o = await order(payment)
    assert.equal(o._tag, "Refused", JSON.stringify(payment))
    assert.match("reason" in o ? o.reason : "", why)
  }
  // USDC on another chain (Base's), or another token on Solana (USDT).
  await refused({ contractAddress: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" }, /not USDC on Solana/)
  await refused({ contractAddress: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB" }, /not USDC on Solana/)
  await refused({ address: "0x1234" }, /malformed address/)
  await refused({ address: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin " }, /malformed address/)
  await refused({ altBasePrice: 0 }, /no usable amount/)
  await refused({ altBasePrice: -5 }, /no usable amount/)
  await refused({ altBasePrice: 1.5 }, /no usable amount/)
  await refused({ altBasePrice: 2 ** 53 }, /no usable amount/)
})

test("a login Bitrefill stops taking (401) is replaced once and the call made again: the customer's, then the shared one; never in a loop", async () => {
  const logins: Array<string> = []
  const used: Array<string> = []
  let refuseAll = false
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    if (String(url).endsWith("/oauth/mcp/token")) {
      logins.push(`login-${logins.length + 1}`)
      return Response.json({ access_token: logins.at(-1), expires_in: 21_600 })
    }
    // Only the MCP calls: the catalog copy that starts with the service reads elsewhere.
    if (!String(url).endsWith("/mcp")) return new Response("Not Found", { status: 404 })
    const token = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? ""
    used.push(token)
    // The first login stops working (as when Bitrefill ends it early); the second works, until everything is refused.
    if (refuseAll || token === "login-1") return new Response("invalid_token", { status: 401 })
    return toolResult({
      response: {
        invoice_id: "inv-1",
        invoice_access_token: "t",
        payment_info: {
          address: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
          altBasePrice: 1,
          contractAddress: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
        }
      }
    })
  }) as typeof fetch
  try {
    const r = await run(
      (b) =>
        Effect.gen(function*() {
          const renewed = yield* b.order([{ id: "amazon-us", value: "10" }], {
            email: "alice@example.com",
            account: "alice"
          })
          const usedBefore = used.length
          refuseAll = true
          const refused = yield* b.order([{ id: "amazon-us", value: "10" }], {
            email: "alice@example.com",
            account: "alice"
          })
          return { renewed, refused, triesAfter: used.length - usedBefore }
        }),
      { ...guestEnv, BITREFILL_CLIENT_SECRET_EXPIRES_AT: "0" },
      withRealLogin
    )
    assert.equal(r.renewed._tag, "Invoiced")
    assert.deepEqual(
      used.slice(0, 2),
      ["login-1", "login-2"],
      "the same call, once more, on a fresh login of the customer's"
    )
    assert.equal(r.refused._tag, "Refused")
    // The customer's login, one new one of theirs, then the shared guest login and its one renewal.
    assert.deepEqual(used.slice(2), ["login-2", "login-3", "login-4", "login-5"])
    assert.equal(r.triesAfter, 4, "each login replaced once, never in a loop")
    assert.deepEqual(logins, ["login-1", "login-2", "login-3", "login-4", "login-5"])
  } finally {
    globalThis.fetch = realFetch
  }
})

test("delivery polls on the shared guest login share one pace, leaving its other calls for orders; customers' own don't wait", async () => {
  // The rule itself: never sooner than the gap after the last poll allowed, and at once when it has been quiet.
  const gap = guestPollGap(DEFAULT_ORDER_LOGINS.sharedPolls)
  assert.equal(gap, 3_000, "20 a minute by default")
  assert.equal(nextGuestPoll(0, 1_000_000, gap), 1_000_000)
  assert.equal(nextGuestPoll(1_000_000, 1_000_500, gap), 1_000_000 + gap)
  assert.equal(guestPollGap(25), 2_400, "the most an admin may set leaves 5 of Bitrefill's 30 for orders")
  // Two cards on their way at once, for no customer in particular: the second is asked about one gap after the first.
  // Then two customers' cards at once: each on their own login, neither waiting.
  const polled: Array<{ at: number; login: string }> = []
  const delivered = await withGuestBitrefill(
    (name, _args, login) => {
      assert.equal(name, "get-invoice-by-id")
      polled.push({ at: Date.now(), login })
      return toolResult({
        invoice_status: "complete",
        orders: [{ order_id: "o-1", status: "delivered", redemption_info: { code: "ABC-123" } }]
      })
    },
    () =>
      run(
        (b) =>
          Effect.gen(function*() {
            const card = [{ id: "amazon-us", value: "10" }]
            const shared = yield* Effect.all([
              b.delivery("inv-1", "token-1", card),
              b.delivery("inv-2", "token-2", card)
            ], {
              concurrency: 2
            })
            const own = yield* Effect.all([
              b.delivery("inv-3", "token-3", card, "alice"),
              b.delivery("inv-4", "token-4", card, "bob")
            ], { concurrency: 2 })
            return [...shared, ...own]
          }),
        guestEnv
      )
  )
  assert.deepEqual(delivered.map((d) => d.cards[0]!._tag), ["Delivered", "Delivered", "Delivered", "Delivered"])
  assert.deepEqual(polled.map((p) => p.login), ["guest-login", "guest-login", "customer-login-1", "customer-login-2"])
  assert.ok(polled[1]!.at - polled[0]!.at >= gap - 100, `polled ${polled[1]!.at - polled[0]!.at} ms apart`)
  assert.ok(polled[3]!.at - polled[2]!.at < 1_000, "customers' own logins don't queue behind each other")
})
