import { ConfigProvider, Context, Effect, Layer, Schedule } from "effect"
import { FetchHttpClient } from "effect/http"
import { SqlClient } from "effect/sql"
import assert from "node:assert/strict"
import { test } from "node:test"
import { DbMemory } from "./Db.ts"
import { plain } from "./Alerts.ts"
import { GuestClient, PriceClient, renewalFailed } from "./GuestClient.ts"
import { sealWith } from "./Seal.ts"
import { alertsInto } from "./testing.ts"

// Our Bitrefill guest clients: seeded from the .env, kept in the settings with each secret sealed, renewed once the
// newest has 60 days or less left, or at once when Bitrefill refuses it. Bitrefill is faked at fetch; nothing is registered.
const KEY = "33".repeat(32)
const DAY = 86_400
const days = (n: number) => Math.floor(Date.now() / 1000) + n * DAY
const REDIRECT = "https://staging-api.luckout.test/bitrefill/callback"
const seed = (expiresAt?: number) => ({
  REDEMPTION_KEY: KEY,
  BITREFILL_CLIENT_NAME: "Luckout (staging)",
  BITREFILL_REDIRECT_URI: REDIRECT,
  BITREFILL_CLIENT_ID: "client-seed",
  BITREFILL_CLIENT_SECRET: "secret-seed",
  ...(expiresAt === undefined ? {} : { BITREFILL_CLIENT_SECRET_EXPIRES_AT: String(expiresAt) })
})

/** Registration and login at fetch. Registered clients are `client-1`, `client-2`…, each with 90 days. */
const fakeBitrefill = (o: { valid?: Array<string>; register?: number } = {}) => {
  const valid = new Set(o.valid ?? [])
  const registered: Array<Record<string, unknown>> = []
  const logins: Array<string> = []
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input instanceof Request ? input.url : input)).pathname
    const body = typeof init?.body === "string"
      ? init.body
      : init?.body instanceof URLSearchParams
      ? init.body.toString()
      : new TextDecoder().decode(init?.body as Uint8Array)
    if (path === "/oauth/mcp/register") {
      // A slow registration, so two at once would overlap.
      await new Promise((r) => setTimeout(r, 20))
      if (o.register) return new Response("Service Unavailable", { status: o.register })
      registered.push(JSON.parse(body))
      const n = registered.length
      valid.add(`client-${n}`)
      return Response.json(
        {
          client_id: `client-${n}`,
          client_secret: `secret-${n}`,
          client_secret_expires_at: days(90),
          token_endpoint_auth_method: "client_secret_post"
        },
        { status: 201 }
      )
    }
    if (path === "/oauth/mcp/token") {
      const p = new URLSearchParams(body)
      const id = p.get("client_id")!
      logins.push(id)
      return valid.has(id) && p.get("client_secret") === id.replace("client", "secret")
        ? Response.json({ access_token: `login-${id}`, expires_in: 21_600 })
        : Response.json({ error: "invalid_client", error_description: "Invalid client_id" }, { status: 400 })
    }
    throw new Error(`unexpected request to ${path}`)
  }) as typeof globalThis.fetch
  return { fetch, registered, logins, refuse: (id: string) => void valid.delete(id) }
}

/** GuestClient on the database the test is given, as a server starting with `env`; `said` gets the admins' alerts. */
const start = (env: Record<string, string>, bitrefill: ReturnType<typeof fakeBitrefill>, said: Array<string>) =>
  Layer.build(GuestClient.layer.pipe(
    Layer.provide(alertsInto(said)),
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, bitrefill.fetch)),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })))
  )).pipe(Effect.map((ctx) => Context.get(ctx, GuestClient)))
const run = <A, E>(e: Effect.Effect<A, E, SqlClient.SqlClient>) => Effect.runPromise(Effect.provide(e, DbMemory))
/** Waits for the check the layer forks at start. */
const settled = (done: () => boolean) =>
  Effect.suspend(() => done() ? Effect.void : Effect.fail("not yet")).pipe(
    Effect.retry({ schedule: Schedule.spaced("10 millis"), times: 200 }),
    Effect.orDie
  )

test("the .env seeds the client; with 60 days or less left it's renewed at start, saved sealed, and kept beside the new one; a restart reads them back", async () => {
  const b = fakeBitrefill({ valid: ["client-seed"] })
  const said: Array<string> = []
  const r = await run(Effect.gen(function*() {
    const first = yield* Effect.scoped(Effect.gen(function*() {
      const g = yield* start(seed(days(59)), b, said)
      yield* settled(() => g.newest()?.id === "client-1")
      return { seedKept: g.byId("client-seed")?.secret, token: yield* g.token() }
    }))
    const sql = yield* SqlClient.SqlClient
    const [row] = yield* sql<{ value: unknown }>`SELECT value FROM settings WHERE key = 'bitrefill_clients'`
    // Restarted, with the .env as it was: the saved clients win, and the new one has 90 days, so nothing is registered.
    const again = yield* Effect.scoped(Effect.gen(function*() {
      const g = yield* start(seed(days(59)), b, said)
      yield* Effect.sleep("50 millis")
      return { newest: g.newest()?.id, seed: g.byId("client-seed")?.secret, newSecret: g.newest()?.secret }
    }))
    return { first, saved: JSON.stringify(row!.value), again }
  }))
  assert.deepEqual(b.registered, [{
    client_name: "Luckout (staging)",
    token_endpoint_auth_method: "client_secret_post",
    grant_types: ["client_credentials", "authorization_code", "refresh_token"],
    redirect_uris: [REDIRECT]
  }])
  assert.deepEqual(b.logins, ["client-1"], "the new client's login is checked, then used: the seed isn't asked again")
  assert.deepEqual(r.first, { seedKept: "secret-seed", token: "login-client-1" })
  assert.equal(said.length, 1)
  assert.match(
    said[0]!,
    /^Bitrefill login renewed: The new one lasts until \d{4}-\d\d-\d\d\. Nothing to do\. \(Why now: the newest client ends in 59 day\(s\)\)$/
  )
  assert.ok(
    !/secret-/.test(r.saved) && r.saved.includes("client-1") && r.saved.includes("client-seed"),
    "both kept, their secrets sealed"
  )
  assert.deepEqual(r.again, { newest: "client-1", seed: "secret-seed", newSecret: "secret-1" })
})

test("the newest isn't renewed while it has more than 60 days left, or no end", async () => {
  for (const expiresAt of [days(61), 0]) {
    const b = fakeBitrefill({ valid: ["client-seed"] })
    const said: Array<string> = []
    const token = await run(Effect.scoped(Effect.gen(function*() {
      const g = yield* start(seed(expiresAt), b, said)
      yield* Effect.sleep("50 millis")
      return yield* g.token()
    })))
    assert.deepEqual([token, b.registered.length, said], ["login-client-seed", 0, []], `ending at ${expiresAt}`)
  }
})

test("a seed whose end isn't known is renewed at start", async () => {
  const b = fakeBitrefill({ valid: ["client-seed"] })
  const said: Array<string> = []
  await run(Effect.scoped(Effect.gen(function*() {
    const g = yield* start(seed(), b, said)
    yield* settled(() => g.newest()?.id === "client-1")
  })))
  assert.match(said[0]!, /renewed: .*\(Why now: the newest client's end isn't known\)/)
})

test("a failed renewal keeps the clients and tells the admins how long the newest lasts; renewing is tried at most once an hour", async () => {
  const b = fakeBitrefill({ valid: ["client-seed"], register: 503 })
  const said: Array<string> = []
  const r = await run(Effect.scoped(Effect.gen(function*() {
    const g = yield* start(seed(days(30)), b, said)
    yield* settled(() => said.length > 0)
    b.refuse("client-seed")
    const refused = yield* g.token().pipe(Effect.flip)
    return { newest: g.newest()?.id, refused: refused.message }
  })))
  assert.equal(r.newest, "client-seed")
  assert.match(
    said[0]!,
    /^Renewing the Bitrefill login failed: The login we use still works until \d{4}-\d\d-\d\d, 30 days from now\. I'll try again tomorrow\. .*\(Error: Bitrefill's registration failed: HTTP 503\)$/
  )
  assert.match(
    r.refused,
    /renewing the Bitrefill login was tried within the hour \(Bitrefill refused the newest client\)/
  )
  assert.equal(said.length, 1, "nothing more said")
  for (const a of said) assert.ok(!/secret-/.test(a), "no secret in an alert")
})

test("a login Bitrefill refuses renews the client at once; two at once register once", async () => {
  const b = fakeBitrefill()
  const said: Array<string> = []
  const tokens = await run(Effect.scoped(Effect.gen(function*() {
    const g = yield* start(seed(days(80)), b, said)
    return yield* Effect.all([g.token(), g.token()], { concurrency: 2 })
  })))
  assert.deepEqual(tokens, ["login-client-1", "login-client-1"])
  assert.equal(b.registered.length, 1)
  assert.match(said[0]!, /^Bitrefill login renewed: .*\(Why now: Bitrefill refused the newest client\)$/)
})

test("a client whose secret has lapsed is gone, and isn't saved again by the next renewal", async () => {
  const b = fakeBitrefill({ valid: ["client-mid"] })
  const said: Array<string> = []
  const saved = [["client-old", days(-1)], ["client-mid", days(20)]].map(([id, expiresAt]) => ({
    id,
    secret: sealWith(Buffer.from(KEY, "hex"), `bitrefill-client:${id}`, String(id).replace("client", "secret")),
    expiresAt
  }))
  const r = await run(Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* sql`INSERT INTO settings (key, value, updated_by) VALUES ('bitrefill_clients', ${
      JSON.stringify(saved)
    }::jsonb, 'server')`
    const kept = yield* Effect.scoped(Effect.gen(function*() {
      const g = yield* start(seed(days(59)), b, said)
      yield* settled(() => g.newest()?.id === "client-1")
      return { old: g.byId("client-old"), mid: g.byId("client-mid")?.secret }
    }))
    const [row] = yield* sql<
      { value: Array<{ id: string }> }
    >`SELECT value FROM settings WHERE key = 'bitrefill_clients'`
    return { ...kept, ids: row!.value.map((c) => c.id) }
  }))
  assert.deepEqual(r, { old: undefined, mid: "secret-mid", ids: ["client-mid", "client-1"] })
})

test("what the admins hear when renewing fails names how long the newest lasts, or that it has lapsed", () => {
  const now = Date.UTC(2027, 1, 1)
  const at = (iso: string) => Date.parse(iso) / 1000
  assert.equal(
    plain(renewalFailed("HTTP 503", { id: "c", secret: "s", expiresAt: at("2027-03-03T00:00:00Z") }, now)),
    "Renewing the Bitrefill login failed: The login we use still works until 2027-03-03, 30 days from now. I'll try again tomorrow. What to do: Nothing yet. If it keeps failing, see deploy/RUNBOOK.md. (Error: HTTP 503)"
  )
  const lapsed = renewalFailed("HTTP 503", { id: "c", secret: "s", expiresAt: at("2027-01-31T00:00:00Z") }, now)
  assert.equal(lapsed.kind, "urgent")
  assert.equal(
    plain(lapsed),
    "Renewing the Bitrefill login failed: The login we use expired on 2027-01-31, so no card can be bought until it renews. What to do: Renew it by hand (deploy/RUNBOOK.md). (Error: HTTP 503)"
  )
})

test("an expiry in milliseconds, or not a finite number, stops the server at start instead of never renewing", async () => {
  const b = fakeBitrefill()
  for (const [expiry, why] of [["1802528701000", /not milliseconds/], ["NaN", /finite number/]] as const) {
    await assert.rejects(
      run(Effect.scoped(start({ ...seed(), BITREFILL_CLIENT_SECRET_EXPIRES_AT: expiry }, b, []))),
      why
    )
  }
})

test("the price client registers itself the first time a lookup needs it, apart from the client that buys, and gives every caller a login of its own", async () => {
  const b = fakeBitrefill({ valid: ["client-seed"] })
  const said: Array<string> = []
  const r = await run(
    Effect.gen(function*() {
      const ctx = yield* Layer.build(
        Layer.mergeAll(GuestClient.layer, PriceClient.layer).pipe(
          Layer.provide(alertsInto(said)),
          Layer.provide(Layer.succeed(FetchHttpClient.Fetch, b.fetch)),
          Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: seed(0) })))
        )
      )
      const prices = Context.get(ctx, PriceClient)
      const guest = Context.get(ctx, GuestClient)
      const before = b.registered.length
      const [one, two] = [yield* prices.mint(), yield* prices.mint()]
      const sql = yield* SqlClient.SqlClient
      const rows = yield* sql<
        { key: string }
      >`SELECT key FROM settings WHERE key LIKE 'bitrefill_%clients' ORDER BY key`
      return { before, one, two, rows: rows.map((x) => x.key), buyer: guest.newest()?.id }
    }).pipe(Effect.scoped)
  )
  assert.equal(r.before, 0, "nothing registered until a lookup needs it")
  assert.deepEqual(b.registered, [{
    client_name: "Luckout (staging) prices",
    token_endpoint_auth_method: "client_secret_post",
    grant_types: ["client_credentials"],
    redirect_uris: []
  }], "no callback: customers never connect through it")
  assert.deepEqual(
    [r.one, r.two],
    [{ token: "login-client-1", expiresIn: 21_600 }, { token: "login-client-1", expiresIn: 21_600 }]
  )
  assert.deepEqual(b.logins, ["client-1", "client-1", "client-1"], "the new client checked, then a login per caller")
  assert.deepEqual(r.rows, ["bitrefill_price_clients"], "kept on its own; the seed from the .env stays the buyer's")
  assert.equal(r.buyer, "client-seed")
  assert.deepEqual(said, [
    `Bitrefill's price client registered: The new one lasts until ${
      new Date(days(90) * 1000).toISOString().slice(0, 10)
    }. Nothing to do. (Why now: the first login asked for)`
  ])
})
