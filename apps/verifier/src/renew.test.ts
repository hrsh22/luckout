// The Worker's own Bitrefill client (ADR-0018): kept in KV, seeded from the secrets, renewed by the daily check or at
// once when Bitrefill refuses it, at most once an hour. Bitrefill, Telegram and KV are faked; nothing is registered.
import assert from "node:assert/strict"
import { afterEach, test } from "node:test"
import { type Client, currentClient, daily, type Env, type Kv, logIn, RENEW_AHEAD } from "./index.ts"

const DAY = 86_400
const now = () => Math.floor(Date.now() / 1000)

/** KV in memory, with a clock that `later` moves on, so a key kept an hour can lapse. */
const memoryKv = () => {
  let skew = 0
  const m = new Map<string, { value: string; until: number }>()
  const kv: Kv & { later(ms: number): void; client(): Client | undefined } = {
    get: async (key) => {
      const e = m.get(key)
      return e && e.until > Date.now() + skew ? JSON.parse(e.value) : null
    },
    put: async (key, value, o) =>
      void m.set(key, { value, until: o?.expirationTtl ? Date.now() + skew + o.expirationTtl * 1000 : Infinity }),
    later: (ms) => void (skew += ms),
    client: () => m.has("bitrefill-client") ? JSON.parse(m.get("bitrefill-client")!.value) : undefined
  }
  return kv
}

/** Bitrefill's registration and login, and Telegram, at fetch. Registered clients are `client-1`, `client-2`… with 90 days. */
const fakeBitrefill = (o: { valid?: Array<string>; register?: number; refuseNew?: boolean } = {}) => {
  const valid = new Set(o.valid ?? [])
  const registered: Array<Record<string, unknown>> = []
  const logins: Array<string> = []
  const alerts: Array<string> = []
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname
    if (url.startsWith("https://api.telegram.org/")) {
      alerts.push(JSON.parse(String(init.body)).text)
      return Response.json({ ok: true })
    }
    if (path === "/oauth/mcp/register") {
      if (o.register) return Response.json({ error: "server_error" }, { status: o.register })
      registered.push(JSON.parse(String(init.body)))
      const id = `client-${registered.length}`
      if (!o.refuseNew) valid.add(id)
      return Response.json(
        {
          client_id: id,
          client_secret: `secret-${registered.length}`,
          client_secret_expires_at: now() + 90 * DAY,
          grant_types: ["client_credentials"]
        },
        { status: 201 }
      )
    }
    if (path === "/oauth/mcp/token") {
      const p = new URLSearchParams(String(init.body))
      logins.push(p.get("client_id")!)
      return valid.has(p.get("client_id")!) &&
          p.get("client_secret") === p.get("client_id")!.replace("client", "secret")
        ? Response.json({ access_token: `login-${p.get("client_id")}`, expires_in: 21_600 })
        : Response.json({ error: "invalid_client", error_description: "Invalid client_id" }, { status: 400 })
    }
    throw new Error(`unexpected request to ${url}`)
  }) as typeof fetch
  return { registered, logins, alerts, revoke: (id: string) => void valid.delete(id) }
}
const realFetch = globalThis.fetch
afterEach(() => void (globalThis.fetch = realFetch))

const envWith = (kv: Kv, seed: Partial<Env> = {}): Env => ({
  PROGRAM_ID: "FM2mRU3R8jtCArHTK4fYiSseDmR9vjhJfPa9D5A2sv3F",
  BITREFILL_CLIENT_NAME: "Luckout verifier (staging)",
  PLACE: "Staging",
  BITREFILL: kv,
  VERIFIER_SECRET_KEY: "",
  VERIFIER_TOKEN: "",
  SOLANA_RPC_URL: "",
  TELEGRAM_BOT_TOKEN: "bot",
  ALERT_TELEGRAM_CHAT_ID: "-100",
  ...seed
})
const keep = (kv: Kv, c: Client) => kv.put("bitrefill-client", JSON.stringify(c))

test("the secrets seed the client until KV holds one; the first daily check renews the seed, checks it logs in, and keeps it", async () => {
  const kv = memoryKv()
  const env = envWith(kv, { BITREFILL_CLIENT_ID: "client-seed", BITREFILL_CLIENT_SECRET: "secret-seed" })
  const b = fakeBitrefill({ valid: ["client-seed"] })
  assert.deepEqual(await currentClient(env), { id: "client-seed", secret: "secret-seed" })
  assert.equal((await logIn(env)).access_token, "login-client-seed", "the seed logs in as it is")

  await daily(env)
  assert.deepEqual(b.registered, [{
    client_name: "Luckout verifier (staging)",
    grant_types: ["client_credentials"],
    token_endpoint_auth_method: "client_secret_post",
    redirect_uris: []
  }])
  assert.deepEqual(b.logins.slice(1), ["client-1"], "the new client is checked before it's kept")
  assert.deepEqual(
    { ...kv.client(), expiresAt: undefined },
    { id: "client-1", secret: "secret-1", expiresAt: undefined }
  )
  assert.equal((await currentClient(env)).id, "client-1", "KV wins over the secrets from then on")
  const ends = new Date(kv.client()!.expiresAt! * 1000).toISOString().slice(0, 10)
  assert.deepEqual(b.alerts, [
    `🧪 <i>Staging</i>\n🔵 <b>The verifier's Bitrefill login renewed</b>\n\nThe new one lasts until ${ends}. Nothing to do.\n\n<blockquote expandable>Why now: its end isn't known</blockquote>`
  ])

  kv.later(2 * 3_600_000)
  await daily(env)
  assert.equal(b.registered.length, 1, "run again, it leaves a fresh client alone")
})

test("the daily check renews a client with 14 days or less left, and leaves one with more, or one that never ends, alone", async () => {
  for (
    const [expiresAt, renewed] of [
      [now() + RENEW_AHEAD + 3_600, false],
      [now() + RENEW_AHEAD - 3_600, true],
      [now() - DAY, true],
      [0, false]
    ] as const
  ) {
    const kv = memoryKv()
    const b = fakeBitrefill({ valid: ["client-old"] })
    await keep(kv, { id: "client-old", secret: "secret-old", expiresAt })
    await daily(envWith(kv))
    assert.equal(b.registered.length, renewed ? 1 : 0, `ending at ${expiresAt}`)
    assert.equal(kv.client()!.id, renewed ? "client-1" : "client-old")
  }
})

test("a failed renewal keeps the current client, tells the admins how long it still lasts, and is tried again an hour later at the soonest", async () => {
  const kv = memoryKv()
  await keep(kv, { id: "client-old", secret: "secret-old", expiresAt: now() + 10 * DAY })
  const env = envWith(kv)
  const b = fakeBitrefill({ valid: ["client-old"], register: 503 })
  await daily(env)
  assert.equal(kv.client()!.id, "client-old")
  assert.equal(b.alerts.length, 1)
  assert.match(
    b.alerts[0]!,
    /^🧪 <i>Staging<\/i>\n🟠 <b>The verifier couldn't renew its Bitrefill login<\/b>\n\nThe current one lasts until \d{4}-\d\d-\d\d\. It tries again tomorrow\.\n\n<b>What to do:<\/b> .*\n\n<blockquote expandable>Why now: it ends in 10 day\(s\)\nError: Bitrefill's registration failed: HTTP 503 server_error<\/blockquote>$/
  )

  const refused = fakeBitrefill({ valid: ["client-old"], refuseNew: true })
  await daily(env)
  assert.equal(refused.registered.length, 0, "tried within the hour: no second registration")
  kv.later(3_600_000 + 1)
  await daily(env)
  assert.equal(refused.registered.length, 1)
  assert.equal(kv.client()!.id, "client-old", "a new client that doesn't log in isn't kept")
  assert.match(
    refused.alerts[0]!,
    /couldn't renew its Bitrefill login[^]*Error: Bitrefill refused the new client's login</
  )
  for (const a of [...b.alerts, ...refused.alerts]) {
    assert.ok(!/secret-|client-/.test(a), "no client or secret in an alert")
  }
})

test("a login Bitrefill refuses (its secret lapsed) renews the client at once, but only once an hour", async () => {
  const kv = memoryKv()
  await keep(kv, { id: "client-old", secret: "secret-old", expiresAt: now() - 60 })
  const env = envWith(kv)
  const b = fakeBitrefill()
  assert.equal((await logIn(env)).access_token, "login-client-1")
  assert.equal(kv.client()!.id, "client-1")
  assert.match(b.alerts[0]!, /Bitrefill login renewed[^]*Why now: Bitrefill refused the current one</)

  b.revoke("client-1")
  await assert.rejects(logIn(env), /renewing our Bitrefill client was tried within the hour/)
  assert.equal(b.registered.length, 1, "a refusal storm registers nothing more")
  kv.later(3_600_000 + 1)
  assert.equal((await logIn(env)).access_token, "login-client-2")
})

test("with no client at all, the first login registers one", async () => {
  const kv = memoryKv()
  const b = fakeBitrefill()
  assert.equal((await logIn(envWith(kv))).access_token, "login-client-1")
  assert.deepEqual(b.logins, ["client-1", "client-1"], "nothing tried with an empty client")
})

test("two daily checks at once leave one working client", async () => {
  const kv = memoryKv()
  await keep(kv, { id: "client-old", secret: "secret-old", expiresAt: now() + DAY })
  const env = envWith(kv)
  fakeBitrefill({ valid: ["client-old"] })
  await Promise.all([daily(env), daily(env)])
  assert.match((await logIn(env)).access_token, /^login-client-\d$/)
})
