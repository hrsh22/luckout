import { ConfigProvider, Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { SqlClient } from "effect/sql"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { test } from "node:test"
import { Bitrefill } from "./Bitrefill.ts"
import { Connect } from "./Connect.ts"
import { DbMemory } from "./Db.ts"
import { type Client, GuestClient } from "./GuestClient.ts"
import { sealWith } from "./Seal.ts"
import { fakeBitrefill, fakeBitrefillOAuth, fakeGuestClient } from "./testing.ts"

// Connect Bitrefill's OAuth login, with Bitrefill's token endpoint faked at fetch.
const KEY = "22".repeat(32)
const ISS = "https://api.bitrefill.com/oauth/mcp"
const env = {
  REDEMPTION_KEY: KEY,
  BITREFILL_REDIRECT_URI: "https://api.luckout.test/bitrefill/callback",
  WEB_ORIGIN: "https://luckout.test"
}
/** `clients`: our guest clients, the newest last (GuestClient.ts); by default one that never lapses. */
const run = <A, E>(
  oauth: ReturnType<typeof fakeBitrefillOAuth>,
  e: Effect.Effect<A, E, Connect | SqlClient.SqlClient>,
  clients?: Array<Client>
) =>
  Effect.runPromise(
    Effect.scoped(e).pipe(Effect.provide(Connect.layer.pipe(
      Layer.provideMerge(DbMemory),
      Layer.provide(Layer.succeed(Bitrefill, fakeBitrefill({ guest: true }))),
      Layer.provide(Layer.succeed(GuestClient, fakeGuestClient(clients))),
      Layer.provide(Layer.succeed(FetchHttpClient.Fetch, oauth.fetch)),
      Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })))
    )))
  )

test("connecting exchanges the code with PKCE and saves the login sealed", async () => {
  const oauth = fakeBitrefillOAuth()
  const r = await run(
    oauth,
    Effect.gen(function*() {
      const connect = yield* Connect
      const url = new URL(yield* connect.url("alice.test"))
      const back = yield* connect.callback(
        new URLSearchParams({ code: "the-code", state: url.searchParams.get("state")!, iss: ISS })
      )
      const exchangedBefore = oauth.calls.length
      const q = new URL(back).searchParams
      yield* connect.finish("alice.test", q.get("code")!, q.get("state")!)
      const sql = yield* SqlClient.SqlClient
      const [row] = yield* sql<
        { tokens: string }
      >`SELECT tokens FROM bitrefill_connections WHERE account_id = 'alice.test'`
      return {
        url,
        back,
        exchangedBefore,
        tokens: row!.tokens,
        connected: yield* connect.connected("alice.test"),
        token: yield* connect.token("alice.test")
      }
    })
  )
  assert.equal(`${r.url.origin}${r.url.pathname}`, "https://api.bitrefill.com/oauth/mcp/authorize")
  const asked = Object.fromEntries(r.url.searchParams)
  assert.deepEqual(
    { ...asked, state: undefined, code_challenge: undefined },
    {
      response_type: "code",
      client_id: "luckout-client",
      redirect_uri: env.BITREFILL_REDIRECT_URI,
      scope: "mcp",
      resource: "https://api.bitrefill.com/mcp",
      code_challenge_method: "S256",
      state: undefined,
      code_challenge: undefined
    }
  )
  assert.match(asked.state!, /^[\w-]+$/, "a URL-safe state")
  assert.ok(!r.url.href.includes("client-secret"))
  const back = new URL(r.back)
  assert.equal(`${back.origin}${back.pathname}`, "https://luckout.test/settings")
  assert.deepEqual(
    [back.searchParams.get("bitrefill"), back.searchParams.get("code"), back.searchParams.get("state")],
    ["finish", "the-code", asked.state]
  )
  assert.equal(r.exchangedBefore, 0, "the callback has no session, so it exchanges nothing")
  const exchange = oauth.grants("authorization_code")[0]!.params
  assert.equal(exchange.get("code"), "the-code")
  assert.equal(exchange.get("redirect_uri"), env.BITREFILL_REDIRECT_URI)
  assert.equal(exchange.get("resource"), "https://api.bitrefill.com/mcp")
  assert.equal(exchange.get("client_secret"), "client-secret", "client_secret_post")
  assert.equal(
    createHash("sha256").update(exchange.get("code_verifier")!).digest("base64url"),
    asked.code_challenge,
    "the verifier sealed in the state"
  )
  assert.ok(!/access-1|refresh-1/.test(r.tokens), "sealed at rest")
  assert.equal(r.connected, true)
  assert.equal(r.token, "access-1")
})

test("the callback refuses a state that's altered or expired, a reply not from Bitrefill, and a declined login", async () => {
  const oauth = fakeBitrefillOAuth()
  const r = await run(
    oauth,
    Effect.gen(function*() {
      const connect = yield* Connect
      const state = new URL(yield* connect.url("alice.test")).searchParams.get("state")!
      const back = (q: Record<string, string>) => connect.callback(new URLSearchParams(q))
      return {
        altered: yield* back({
          code: "c",
          state: state.slice(0, 20) + (state[20] === "A" ? "B" : "A") + state.slice(21),
          iss: ISS
        }),
        // Sealed with our own key, as nobody else could, but its 10 minutes are up.
        expired: yield* back({
          code: "c",
          state: sealWith(Buffer.from(KEY, "hex"), "bitrefill-state", {
            account: "alice.test",
            verifier: "v",
            until: Date.now() - 1
          }),
          iss: ISS
        }),
        missing: yield* back({ code: "c", iss: ISS }),
        otherIssuer: yield* back({ code: "c", state, iss: "https://evil.example/oauth/mcp" }),
        noIssuer: yield* back({ code: "c", state }),
        declined: yield* back({ error: "access_denied", state, iss: ISS }),
        connected: yield* connect.connected("alice.test")
      }
    })
  )
  const { connected, ...backs } = r
  for (const [what, to] of Object.entries(backs)) {
    assert.equal(to, "https://luckout.test/settings?bitrefill=failed", what)
  }
  assert.deepEqual(oauth.calls, [], "no code exchanged")
  assert.equal(connected, false)
})

test("two orders renewing one customer's login at once take turns: one refresh, both get the new token, still connected", async () => {
  // The first access token lasts a minute, so both need it renewed; a refresh token works once.
  const oauth = fakeBitrefillOAuth(60)
  const r = await run(
    oauth,
    Effect.gen(function*() {
      const connect = yield* Connect
      const state = new URL(yield* connect.url("alice.test")).searchParams.get("state")!
      yield* connect.finish("alice.test", "the-code", state)
      const tokens = yield* Effect.all([connect.token("alice.test"), connect.token("alice.test")], { concurrency: 2 })
      return { tokens, connected: yield* connect.connected("alice.test") }
    })
  )
  assert.deepEqual(r.tokens, ["access-2", "access-2"])
  assert.equal(oauth.grants("refresh_token").length, 1, "the second waited and found the renewed token")
  assert.equal(r.connected, true, "never taken for a lapsed login")
})

test("disconnecting revokes the login at Bitrefill and forgets it", async () => {
  const oauth = fakeBitrefillOAuth()
  const r = await run(
    oauth,
    Effect.gen(function*() {
      const connect = yield* Connect
      const state = new URL(yield* connect.url("alice.test")).searchParams.get("state")!
      yield* connect.finish("alice.test", "the-code", state)
      yield* connect.disconnect("alice.test")
      return { connected: yield* connect.connected("alice.test"), token: yield* connect.token("alice.test") }
    })
  )
  const revoke = oauth.calls.find((c) => c.path === "/oauth/mcp/revoke")!.params
  assert.deepEqual([revoke.get("token"), revoke.get("token_type_hint")], ["refresh-1", "refresh_token"])
  assert.deepEqual(r, { connected: false, token: undefined })
})

test("a login started from another Luckout account is refused when finished here, so nobody can attach their Bitrefill login to ours", async () => {
  const oauth = fakeBitrefillOAuth()
  const r = await run(
    oauth,
    Effect.gen(function*() {
      const connect = yield* Connect
      // Mallory starts connecting, then gets Alice to finish the Bitrefill login: Alice's browser lands on our Settings page.
      const state = new URL(yield* connect.url("mallory.test")).searchParams.get("state")!
      const back =
        new URL(yield* connect.callback(new URLSearchParams({ code: "alices-code", state, iss: ISS }))).searchParams
      const refused = yield* connect.finish("alice.test", back.get("code")!, back.get("state")!).pipe(Effect.flip)
      const expired = yield* connect.finish(
        "alice.test",
        "c",
        sealWith(Buffer.from(KEY, "hex"), "bitrefill-state", {
          account: "alice.test",
          verifier: "v",
          until: Date.now() - 1
        })
      ).pipe(Effect.flip)
      return {
        refused: refused.message,
        expired: expired.message,
        alice: yield* connect.connected("alice.test"),
        mallory: yield* connect.connected("mallory.test")
      }
    })
  )
  assert.match(r.refused, /started from another Luckout account/)
  assert.match(r.expired, /took too long/)
  assert.deepEqual([r.alice, r.mallory], [false, false])
  assert.deepEqual(oauth.calls, [], "no code exchanged")
})

test("a renewal leaves each Connection on the client it was made under, refreshed and revoked with it, until that client lapses; new ones take the newest", async () => {
  const oauth = fakeBitrefillOAuth()
  const days = (n: number) => Math.floor(Date.now() / 1000) + n * 86_400
  const clients: Array<Client> = [{ id: "client-a", secret: "secret-a", expiresAt: days(55) }]
  const sent = (c: { params: URLSearchParams }) => [c.params.get("client_id"), c.params.get("client_secret")]
  const r = await run(
    oauth,
    Effect.gen(function*() {
      const connect = yield* Connect
      const connectAs = (who: string) =>
        Effect.flatMap(
          connect.url(who),
          (url) => connect.finish(who, "the-code", new URL(url).searchParams.get("state")!)
        )
      yield* connectAs("alice.test")
      // Carol starts logging in at Bitrefill just before the renewal, and comes back after it.
      const carols = new URL(yield* connect.url("carol.test")).searchParams.get("state")!
      clients.push({ id: "client-b", secret: "secret-b", expiresAt: days(90) })
      yield* connect.finish("carol.test", "the-code", carols)
      const bobsUrl = new URL(yield* connect.url("bob.test"))
      yield* connect.finish("bob.test", "the-code", bobsUrl.searchParams.get("state")!)
      const alice = yield* connect.token("alice.test", true)
      const before = { alice: yield* connect.connected("alice.test"), refreshes: oauth.grants("refresh_token").length }
      // client-a's secret lapses.
      clients[0] = { ...clients[0]!, expiresAt: days(0) - 1 }
      const after = {
        connected: yield* connect.connected("alice.test"),
        token: yield* connect.token("alice.test", true),
        carol: yield* connect.token("carol.test"),
        refreshes: oauth.grants("refresh_token").length
      }
      yield* connect.disconnect("bob.test")
      const sql = yield* SqlClient.SqlClient
      return {
        bobsClient: bobsUrl.searchParams.get("client_id"),
        alice,
        before,
        after,
        rows: yield* sql<{ account_id: string }>`SELECT account_id FROM bitrefill_connections ORDER BY account_id`
      }
    }),
    clients
  )
  const codes = oauth.grants("authorization_code").map(sent)
  assert.deepEqual(
    codes,
    [["client-a", "secret-a"], ["client-a", "secret-a"], ["client-b", "secret-b"]],
    "Carol's login finishes under the client it started with; Bob's starts with the newest"
  )
  assert.equal(r.bobsClient, "client-b")
  assert.deepEqual(
    sent(oauth.grants("refresh_token")[0]!),
    ["client-a", "secret-a"],
    "Alice's is refreshed with her own client after the renewal"
  )
  assert.deepEqual(r.before, { alice: true, refreshes: 1 })
  assert.equal(r.alice, "access-4")
  assert.deepEqual(
    r.after,
    { connected: false, token: undefined, carol: undefined, refreshes: 1 },
    "once client-a lapses its Connections end, with no refresh tried"
  )
  assert.deepEqual(sent(oauth.calls.find((c) => c.path === "/oauth/mcp/revoke")!), ["client-b", "secret-b"])
  assert.deepEqual(r.rows, [], "Alice's and Carol's forgotten, Bob's disconnected")
})

test("Bitrefill refusing a Connection's client on a refresh ends that Connection, as a refused refresh does", async () => {
  const oauth = fakeBitrefillOAuth(60)
  const refusing =
    ((input: RequestInfo | URL, init?: RequestInit) =>
      new URLSearchParams(String(init?.body)).get("grant_type") === "refresh_token"
        ? Promise.resolve(
          Response.json({ error: "invalid_client", error_description: "Invalid client_id" }, { status: 400 })
        )
        : oauth.fetch(input, init)) as typeof fetch
  const r = await run(
    { ...oauth, fetch: refusing },
    Effect.gen(function*() {
      const connect = yield* Connect
      yield* connect.finish(
        "alice.test",
        "the-code",
        new URL(yield* connect.url("alice.test")).searchParams.get("state")!
      )
      return { token: yield* connect.token("alice.test"), connected: yield* connect.connected("alice.test") }
    })
  )
  assert.deepEqual(r, { token: undefined, connected: false })
})
