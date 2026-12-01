/**
 * The verifier (ADR-0018), as a Cloudflare Worker: it holds the verifier's key, off our VM, and answers the server's
 * POST /cosign with its signature on one prepared transaction, once `check` passes. A refusal goes to the admins'
 * Telegram chat from here, so a server that was broken into can't hide it. VERIFIER_TOKEN only keeps strangers out:
 * what keeps money safe is the checks, which read Bitrefill and the chain for themselves.
 */
import { decode as decodeToon } from "@toon-format/toon"
import { base58, check, type Invoice, type Io, Refusal, Refused, type RpcTransaction, Unavailable, usdc } from "./check.ts"

export interface Env {
  /** This environment's program. */
  readonly PROGRAM_ID: string
  /** Secrets (deploy/README.md): the verifier's key (base58, 64 bytes), the server's token, a paid RPC, our own Bitrefill guest client, the admins' bot. */
  readonly VERIFIER_SECRET_KEY: string
  readonly VERIFIER_TOKEN: string
  readonly SOLANA_RPC_URL: string
  readonly BITREFILL_CLIENT_ID: string
  readonly BITREFILL_CLIENT_SECRET: string
  readonly TELEGRAM_BOT_TOKEN: string
  readonly ALERT_TELEGRAM_CHAT_ID: string
}
interface Ctx { waitUntil(p: Promise<unknown>): void }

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
  const pkcs8 = Uint8Array.from([...[0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20], ...bytes.subarray(0, 32)])
  return { publicKey: base58.encode(bytes.subarray(32)), key: await crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, false, ["sign"]) }
}

/** Says `text` in the admins' chat; never fails the answer. */
export const alert = (env: Env, text: string) =>
  fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: env.ALERT_TELEGRAM_CHAT_ID, text, link_preview_options: { is_disabled: true } }),
    signal: AbortSignal.timeout(10_000)
  }).then((r) => void (r.ok || console.error("alert not delivered: HTTP", r.status)), (e) => console.error("alert not delivered:", e?.name))

/**
 * A tool's answer over MCP (SSE or JSON), its text decoded as TOON or JSON, as Bitrefill.ts does. An error, or an answer
 * that doesn't read, is Bitrefill's trouble, not a verdict: the server asks again.
 */
export const toolAnswer = (body: string): unknown => {
  try {
    const line = body.split("\n").find((l) => l.startsWith("data: ")) ?? body
    const { result, error } = JSON.parse(line.replace(/^data: /, ""))
    const text: string = result?.content?.[0]?.text ?? ""
    if (error || result?.isError) return new Unavailable(`Bitrefill couldn't read the invoice: ${String(error?.message ?? text).slice(0, 200)}`)
    return text.trimStart().startsWith("{") ? JSON.parse(text) : decodeToon(text)
  } catch {
    return new Unavailable("Bitrefill's answer didn't read")
  }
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
    if (!res.ok || body.error || !("result" in body)) throw new Unavailable(`the RPC failed: HTTP ${res.status} ${body.error?.message ?? ""}`.trim())
    return body.result as A
  }
  const guestToken = async (renew: boolean) => {
    if (login && login.until > Date.now() && !renew) return login.token
    const res = await fetch(`${BITREFILL}/oauth/mcp/token`, {
      method: "POST",
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: env.BITREFILL_CLIENT_ID, client_secret: env.BITREFILL_CLIENT_SECRET, scope: "mcp", resource: MCP }),
      signal: AbortSignal.timeout(10_000)
    }).catch((e) => {
      throw new Unavailable(`Bitrefill's login didn't answer (${e?.name})`)
    })
    if (!res.ok) throw new Unavailable(`Bitrefill's login failed: HTTP ${res.status} (has the client secret expired?)`)
    const t = await res.json() as { access_token: string; expires_in: number }
    login = { token: t.access_token, until: Date.now() + (t.expires_in - 300) * 1000 }
    return t.access_token
  }
  const tool = async (name: string, args: object, renew = false): Promise<unknown> => {
    const res = await fetch(MCP, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${await guestToken(renew)}` },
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
  const invoice = async (id: string, token: string) => await tool("get-invoice-by-id", { invoice_id: id, invoice_access_token: token }) as Invoice
  return {
    account: async (key) => {
      const r = await rpc<{ value: { owner: string; data: [string, string] } | null }>("getAccountInfo", [key, { encoding: "base64", commitment: "confirmed" }])
      return r.value ? { owner: r.value.owner, data: Uint8Array.from(atob(r.value.data[0]), (c) => c.charCodeAt(0)) } : undefined
    },
    transaction: async (signature) =>
      (await rpc<RpcTransaction | null>("getTransaction", [signature, { encoding: "json", maxSupportedTransactionVersion: 0, commitment: "confirmed" }])) ?? undefined,
    invoice,
    price: async (product, value) => {
      const p = await tool("get-product-details", { product_id: product, currency: "USD" }) as { packages?: ReadonlyArray<{ package_value?: unknown; payment_price?: unknown }> }
      return usdc(String(p.packages?.find((x) => String(x.package_value) === value)?.payment_price ?? ""))
    }
  }
}

export const handle = async (req: Request, env: Env, ctx: Ctx, io: Io): Promise<Response> => {
  if (req.method !== "POST" || new URL(req.url).pathname !== "/cosign") return answer(404, { error: "not found" })
  const auth = req.headers.get("authorization") ?? ""
  if (!env.VERIFIER_TOKEN || !(await sameSecret(auth, `Bearer ${env.VERIFIER_TOKEN}`))) return answer(401, { error: "unauthorized" })
  const body = await req.json().catch(() => undefined) as { transaction?: unknown; invoice?: { id?: unknown; token?: unknown } } | undefined
  // An invoice id is Bitrefill's UUID; anything else (say, a long one to break the alert below) is turned away.
  if (typeof body?.transaction !== "string" || typeof body.invoice?.id !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(body.invoice.id) || typeof body.invoice.token !== "string") {
    return answer(400, { error: "expected { transaction, invoice: { id, token } }" })
  }
  const request = { transaction: body.transaction, invoice: { id: body.invoice.id, token: body.invoice.token } }
  const where = env.PROGRAM_ID.slice(0, 4)
  try {
    const me = await keyOf(env.VERIFIER_SECRET_KEY)
    const ok = await check(request, env.PROGRAM_ID, me.publicKey, io)
    const signature = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, me.key, ok.message))
    return answer(200, { signature: base58.encode(signature) })
  } catch (e) {
    if (e instanceof Refusal) {
      const what = e instanceof Refused ? `a ${e.kind}${e.checkout ? ` for Checkout ${e.checkout}` : ""}` : "a transaction"
      ctx.waitUntil(alert(env, `⛔ Luckout verifier [${where}]: refused to sign ${what} (invoice ${request.invoice.id}): ${e.message}`.slice(0, 3_000)))
      return answer(422, { refused: e.message })
    }
    if (e instanceof Unavailable) return answer(503, { error: e.message })
    console.error("verifier failed", e)
    return answer(500, { error: "the verifier failed" })
  }
}

export default {
  fetch: (req: Request, env: Env, ctx: Ctx) => handle(req, env, ctx, liveIo(env))
}
