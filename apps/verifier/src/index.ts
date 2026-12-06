/**
 * The verifier (ADR-0018), as a Cloudflare Worker: it holds the verifier's key, off our VM, and answers the server's
 * POST /cosign with its signature on one prepared transaction, once `check` passes. A refusal goes to the admins'
 * Telegram chat from here, so a server that was broken into can't hide it. VERIFIER_TOKEN only keeps strangers out:
 * what keeps money safe is the checks, which read Bitrefill and the chain for themselves. A daily Cron Trigger renews
 * its own Bitrefill guest client before the secret's 90 days run out.
 */
import { decode as decodeToon } from "@toon-format/toon"
import {
  base58,
  check,
  type Invoice,
  type Io,
  Refusal,
  Refused,
  type RpcTransaction,
  Unavailable,
  usdc
} from "./check.ts"

/** The little of Workers KV we use. */
export interface Kv {
  get(key: string, type: "json"): Promise<unknown>
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>
}

export interface Env {
  /** This environment's program, and the name our Bitrefill client registers under. */
  readonly PROGRAM_ID: string
  readonly BITREFILL_CLIENT_NAME: string
  /** Where this Worker runs, said on its alerts ("Staging"); production's have none. */
  readonly PLACE?: string
  /** Where our current Bitrefill client lives (wrangler.jsonc). */
  readonly BITREFILL: Kv
  /** Secrets (deploy/README.md): the verifier's key (base58, 64 bytes), the server's token, a paid RPC, the admins' bot. */
  readonly VERIFIER_SECRET_KEY: string
  readonly VERIFIER_TOKEN: string
  readonly SOLANA_RPC_URL: string
  readonly TELEGRAM_BOT_TOKEN: string
  readonly ALERT_TELEGRAM_CHAT_ID: string
  /** Only the first seed of our Bitrefill guest client, while KV holds none. */
  readonly BITREFILL_CLIENT_ID?: string
  readonly BITREFILL_CLIENT_SECRET?: string
}
interface Ctx {
  waitUntil(p: Promise<unknown>): void
}

const BITREFILL = "https://api.bitrefill.com"
const MCP = `${BITREFILL}/mcp`

const answer = (status: number, body: unknown) => Response.json(body, { status })

/** Constant time, on digests, so a wrong token's length or first bytes say nothing. */
const sameSecret = async (a: string, b: string) => {
  const digest = async (s: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))
  const [x, y] = await Promise.all([digest(a), digest(b)])
  return x.reduce((d, v, i) => d | (v ^ y[i]!), 0) === 0
}

/** The verifier's key: the 64-byte secret Solana tools export, its seed then its public key. */
const keyOf = async (secret: string) => {
  const bytes = base58.decode(secret)
  if (bytes.length !== 64) throw new Error("VERIFIER_SECRET_KEY isn't a 64-byte key")
  const pkcs8 = Uint8Array.from([...[
    0x30,
    0x2e,
    0x02,
    0x01,
    0x00,
    0x30,
    0x05,
    0x06,
    0x03,
    0x2b,
    0x65,
    0x70,
    0x04,
    0x22,
    0x04,
    0x20
  ], ...bytes.subarray(0, 32)])
  return {
    publicKey: base58.encode(bytes.subarray(32)),
    key: await crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, false, ["sign"])
  }
}

/** Something the admins should hear about, in plain words, as the server's alerts read (apps/server/src/Alerts.ts). */
export interface Alert {
  /** 🔴 act now, 🟠 look soon, 🔵 for the record. */
  readonly mark: "🔴" | "🟠" | "🔵"
  readonly title: string
  readonly text: string
  readonly todo?: string
  /** Ids and errors, folded under the message. */
  readonly details?: ReadonlyArray<readonly [string, string]>
}

const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

/** An alert as Telegram HTML: where it's from (off production), its mark and title, what to do, details folded. */
export const alertHtml = (env: Pick<Env, "PLACE">, a: Alert) =>
  [
    ...(env.PLACE ? [`🧪 <i>${escape(env.PLACE)}</i>`] : []),
    `${a.mark} <b>${escape(a.title)}</b>`,
    "",
    escape(a.text),
    ...(a.todo ? ["", `<b>What to do:</b> ${escape(a.todo)}`] : []),
    ...(a.details?.length
      ? [
        "",
        `<blockquote expandable>${a.details.map(([k, v]) => `${escape(k)}: ${escape(v)}`).join("\n")}</blockquote>`
      ]
      : [])
  ].join("\n")

/** Says `alert` in the admins' chat; never fails the answer. */
export const alert = (env: Env, a: Alert) =>
  fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      chat_id: env.ALERT_TELEGRAM_CHAT_ID,
      text: alertHtml(env, a),
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true }
    }),
    signal: AbortSignal.timeout(10_000)
  }).then(
    (r) => void (r.ok || console.error("alert not delivered: HTTP", r.status)),
    (e) => console.error("alert not delivered:", e?.name)
  )

/**
 * A tool's answer over MCP (SSE or JSON), its text decoded as TOON or JSON, as Bitrefill.ts does. An error, or an answer
 * that doesn't read, is Bitrefill's trouble, not a verdict: the server asks again.
 */
export const toolAnswer = (body: string): unknown => {
  try {
    const line = body.split("\n").find((l) => l.startsWith("data: ")) ?? body
    const { result, error } = JSON.parse(line.replace(/^data: /, ""))
    const text: string = result?.content?.[0]?.text ?? ""
    if (error || result?.isError) {
      return new Unavailable(`Bitrefill couldn't read the invoice: ${String(error?.message ?? text).slice(0, 200)}`)
    }
    return text.trimStart().startsWith("{") ? JSON.parse(text) : decodeToon(text)
  } catch {
    return new Unavailable("Bitrefill's answer didn't read")
  }
}

/**
 * Our Bitrefill guest client. Its secret lapses after 90 days and can't be renewed in place, so renewing is registering a
 * new one. `expiresAt`: the secret's end, in seconds since 1970 (0: it never ends); unknown for the seed.
 */
export interface Client {
  readonly id: string
  readonly secret: string
  readonly expiresAt?: number
}
const CLIENT = "bitrefill-client"
/** Set for an hour by each try, so a Bitrefill outage can't set off a registration on every request. */
const TRIED = "bitrefill-renewal-tried"
/** A client with this little left (in seconds) is renewed by the daily check. */
export const RENEW_AHEAD = 14 * 86_400

/** The client in KV, or, until there is one, the secrets that seed it. */
export const currentClient = async (env: Env): Promise<Client> =>
  (await env.BITREFILL.get(CLIENT, "json") as Client | null) ??
    { id: env.BITREFILL_CLIENT_ID ?? "", secret: env.BITREFILL_CLIENT_SECRET ?? "" }

const lasts = (c: Client) =>
  c.expiresAt === undefined
    ? "until a day we don't know"
    : c.expiresAt === 0
    ? "for good"
    : `until ${new Date(c.expiresAt * 1000).toISOString().slice(0, 10)}`

/** A guest login (6 hours) with `c`; "invalid_client" once Bitrefill no longer takes it. */
const tokenFor = async (c: Client) => {
  const res = await fetch(`${BITREFILL}/oauth/mcp/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: c.id,
      client_secret: c.secret,
      scope: "mcp",
      resource: MCP
    }),
    signal: AbortSignal.timeout(10_000)
  }).catch((e) => {
    throw new Unavailable(`Bitrefill's login didn't answer (${e?.name})`)
  })
  if (res.ok) return await res.json() as { access_token: string; expires_in: number }
  if ((await res.json().catch(() => ({})) as { error?: unknown }).error === "invalid_client") {
    return "invalid_client" as const
  }
  throw new Unavailable(`Bitrefill's login failed: HTTP ${res.status}`)
}

/**
 * Registers a new client, checks it logs in, then keeps it in KV, and tells the admins either way. At most one try an
 * hour. The old client still works until its own end, so two runs racing only leave one unused client behind.
 */
export const renew = async (env: Env, why: string): Promise<Client> => {
  const old = await currentClient(env)
  if (await env.BITREFILL.get(TRIED, "json") !== null) {
    throw new Unavailable(`renewing our Bitrefill client was tried within the hour (${why})`)
  }
  await env.BITREFILL.put(TRIED, JSON.stringify(Date.now()), { expirationTtl: 3_600 })
  try {
    const res = await fetch(`${BITREFILL}/oauth/mcp/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      // The exact request Bitrefill took for our first client (2026-12-01): no callback, as an empty list.
      body: JSON.stringify({
        client_name: env.BITREFILL_CLIENT_NAME,
        grant_types: ["client_credentials"],
        token_endpoint_auth_method: "client_secret_post",
        redirect_uris: []
      }),
      signal: AbortSignal.timeout(10_000)
    }).catch((e) => {
      throw new Unavailable(`Bitrefill's registration didn't answer (${e?.name})`)
    })
    // Never the reply itself in a message: it holds the secret.
    const r = await res.json().catch(() => ({})) as {
      client_id?: unknown
      client_secret?: unknown
      client_secret_expires_at?: unknown
      error?: unknown
    }
    if (
      !res.ok || typeof r.client_id !== "string" || typeof r.client_secret !== "string" ||
      typeof r.client_secret_expires_at !== "number"
    ) {
      throw new Unavailable(
        `Bitrefill's registration failed: HTTP ${res.status}${
          typeof r.error === "string" ? ` ${r.error.slice(0, 60)}` : ""
        }`
      )
    }
    const next: Client = { id: r.client_id, secret: r.client_secret, expiresAt: r.client_secret_expires_at }
    if (await tokenFor(next) === "invalid_client") throw new Unavailable("Bitrefill refused the new client's login")
    await env.BITREFILL.put(CLIENT, JSON.stringify(next))
    await alert(env, {
      mark: "🔵",
      title: "The verifier's Bitrefill login renewed",
      text: `The new one lasts ${lasts(next)}. Nothing to do.`,
      details: [["Why now", why]]
    })
    return next
  } catch (e) {
    await alert(env, {
      mark: "🟠",
      title: "The verifier couldn't renew its Bitrefill login",
      text: `The current one lasts ${lasts(old)}. It tries again tomorrow.`,
      todo: "If it keeps failing, see deploy/RUNBOOK.md.",
      details: [["Why now", why], ["Error", e instanceof Unavailable ? e.message : "it failed"]]
    })
    throw e
  }
}

/** A guest login with our client. One Bitrefill refuses (its secret lapsed) is renewed at once, at most once an hour. */
export const logIn = async (env: Env) => {
  const c = await currentClient(env)
  const t = c.id ? await tokenFor(c) : "invalid_client"
  if (t !== "invalid_client") return t
  const again = await tokenFor(await renew(env, c.id ? "Bitrefill refused the current one" : "it had none"))
  if (again === "invalid_client") throw new Unavailable("Bitrefill refused our new client's login")
  return again
}

/** The daily Cron Trigger: a client with 14 days or less left, or the seed (its end unknown), is renewed. */
export const daily = async (env: Env) => {
  const c = await currentClient(env)
  if (c.expiresAt === 0 || (c.expiresAt !== undefined && c.expiresAt - Date.now() / 1000 > RENEW_AHEAD)) return
  // A failure has told the admins already.
  await renew(
    env,
    c.expiresAt === undefined
      ? "its end isn't known"
      : `it ends in ${Math.max(0, Math.ceil((c.expiresAt - Date.now() / 1000) / 86_400))} day(s)`
  )
    .catch(() => undefined)
}

/** Our guest login, kept while it lasts (6 hours, renewed 5 minutes early). */
let login: { readonly token: string; readonly until: number } | undefined

/** Bitrefill and the RPC, read for real. */
export const liveIo = (env: Env): Io => {
  const rpc = async <A>(method: string, params: ReadonlyArray<unknown>): Promise<A> => {
    const res = await fetch(env.SOLANA_RPC_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(8_000)
    }).catch((e) => {
      throw new Unavailable(`the RPC didn't answer (${e?.name})`)
    })
    const body = await res.json().catch(() => ({})) as { result?: A; error?: { message?: string } }
    if (!res.ok || body.error || !("result" in body)) {
      throw new Unavailable(`the RPC failed: HTTP ${res.status} ${body.error?.message ?? ""}`.trim())
    }
    return body.result as A
  }
  const guestToken = async (renew: boolean) => {
    if (login && login.until > Date.now() && !renew) return login.token
    const t = await logIn(env)
    login = { token: t.access_token, until: Date.now() + (t.expires_in - 300) * 1000 }
    return t.access_token
  }
  const tool = async (name: string, args: object, renew = false): Promise<unknown> => {
    const res = await fetch(MCP, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${await guestToken(renew)}`
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      signal: AbortSignal.timeout(20_000)
    }).catch((e) => {
      throw new Unavailable(`Bitrefill didn't answer (${e?.name})`)
    })
    if (res.status === 401 && !renew) return tool(name, args, true)
    if (!res.ok) throw new Unavailable(`Bitrefill answered HTTP ${res.status}`)
    const read = toolAnswer(await res.text())
    if (read instanceof Unavailable) throw read
    return read
  }
  const invoice = async (id: string, token: string) =>
    await tool("get-invoice-by-id", { invoice_id: id, invoice_access_token: token }) as Invoice
  return {
    account: async (key) => {
      const r = await rpc<{ value: { owner: string; data: [string, string] } | null }>("getAccountInfo", [key, {
        encoding: "base64",
        commitment: "confirmed"
      }])
      return r.value
        ? { owner: r.value.owner, data: Uint8Array.from(atob(r.value.data[0]), (c) => c.charCodeAt(0)) }
        : undefined
    },
    transaction: async (signature) =>
      (await rpc<RpcTransaction | null>("getTransaction", [signature, {
        encoding: "json",
        maxSupportedTransactionVersion: 0,
        commitment: "confirmed"
      }])) ?? undefined,
    invoice,
    price: async (product, value) => {
      const p = await tool("get-product-details", { product_id: product, currency: "USD" }) as {
        packages?: ReadonlyArray<{ package_value?: unknown; payment_price?: unknown }>
      }
      return usdc(String(p.packages?.find((x) => String(x.package_value) === value)?.payment_price ?? ""))
    }
  }
}

export const handle = async (req: Request, env: Env, ctx: Ctx, io: Io): Promise<Response> => {
  if (req.method !== "POST" || new URL(req.url).pathname !== "/cosign") return answer(404, { error: "not found" })
  const auth = req.headers.get("authorization") ?? ""
  if (!env.VERIFIER_TOKEN || !(await sameSecret(auth, `Bearer ${env.VERIFIER_TOKEN}`))) {
    return answer(401, { error: "unauthorized" })
  }
  const body = await req.json().catch(() => undefined) as {
    transaction?: unknown
    invoice?: { id?: unknown; token?: unknown }
  } | undefined
  // An invoice id is Bitrefill's UUID; anything else (say, a long one to break the alert below) is turned away.
  if (
    typeof body?.transaction !== "string" || typeof body.invoice?.id !== "string" ||
    !/^[A-Za-z0-9-]{1,64}$/.test(body.invoice.id) || typeof body.invoice.token !== "string"
  ) {
    return answer(400, { error: "expected { transaction, invoice: { id, token } }" })
  }
  const request = { transaction: body.transaction, invoice: { id: body.invoice.id, token: body.invoice.token } }
  try {
    const me = await keyOf(env.VERIFIER_SECRET_KEY)
    const ok = await check(request, env.PROGRAM_ID, me.publicKey, io)
    const signature = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, me.key, ok.message))
    return answer(200, { signature: base58.encode(signature) })
  } catch (e) {
    if (e instanceof Refusal) {
      const what = !(e instanceof Refused)
        ? "a transaction"
        : e.kind === "settle"
        ? "a checkout's settlement"
        : e.kind === "advance"
        ? "a payment's advance from the Vault"
        : `a ${e.kind}`
      ctx.waitUntil(
        alert(env, {
          mark: "🔴",
          title: "The verifier refused to sign",
          text: `It wouldn't co-sign ${what}, so it didn't go through.`,
          todo: "Check the invoice. If the refusal is wrong, remove the verifier in Admin and press Retry now.",
          details: [
            ...(e instanceof Refused && e.checkout ? [["Checkout", e.checkout] as const] : []),
            ["Bitrefill invoice", request.invoice.id],
            ["Reason", e.message.slice(0, 2_000)]
          ]
        })
      )
      return answer(422, { refused: e.message })
    }
    if (e instanceof Unavailable) return answer(503, { error: e.message })
    console.error("verifier failed", e)
    return answer(500, { error: "the verifier failed" })
  }
}

export default {
  fetch: (req: Request, env: Env, ctx: Ctx) => handle(req, env, ctx, liveIo(env)),
  scheduled: (_controller: unknown, env: Env, ctx: Ctx) => ctx.waitUntil(daily(env))
}
