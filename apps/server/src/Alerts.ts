import { Config, Context, Effect, Layer, Option, Redacted } from "effect"
import { SqlClient } from "effect/sql"
import { ChatRecord } from "./ChatRecord.ts"
import { Cluster } from "./Solana.ts"

/**
 * What an alert is about, which sets its mark: act now, look soon, sorted, an admin changed something, the
 * Telegram Agent's AI, the site's security, or for the record.
 */
export type AlertKind = "urgent" | "warning" | "resolved" | "change" | "ai" | "security" | "info"

export const MARKS: Record<AlertKind, string> = {
  urgent: "🔴",
  warning: "🟠",
  resolved: "🟢",
  change: "⚙️",
  ai: "🟣",
  security: "🛡️",
  info: "🔵"
}

/** A button under an alert: a transaction or an account on Solscan, or a page of the web app ("/admin/…"). */
export type AlertLink =
  & { readonly label: string }
  & ({ readonly tx: string } | { readonly account: string } | { readonly page: string })

/**
 * Something a human should hear about, in plain words: a short title, a sentence or two, what to do. Ids, addresses
 * and error messages go in `details`, folded under the message, never in the sentence.
 */
export interface Alert {
  readonly kind: AlertKind
  /** A few words: "A customer's refund is waiting". */
  readonly title: string
  /** What happened. With `by`, it follows that admin's name: "set the fee payer's alert line to 0.025 SOL." */
  readonly text: string
  /** What a human should do about it, if anything. */
  readonly todo?: string
  /** The admin who did it, by account: shown as their Telegram name, or a short address. */
  readonly by?: string
  readonly details?: ReadonlyArray<readonly [label: string, value: string]>
  readonly links?: ReadonlyArray<AlertLink>
}

/** An alert on one line, for the log (and tests): its title, text, what to do and details. */
export const plain = (a: Alert, by = a.by) =>
  [
    `${a.title}:`,
    by ? `${by} ${a.text}` : a.text,
    ...(a.todo ? [`What to do: ${a.todo}`] : []),
    ...(a.details?.length ? [`(${a.details.map(([k, v]) => `${k}: ${v}`).join("; ")})`] : [])
  ].join(" ")

/** "BoWQ…Wxg9" for an address; anything else as it is. */
export const short = (id: string) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(id) ? `${id.slice(0, 4)}…${id.slice(-4)}` : id

const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

/**
 * Where this deployment is, said on each of its alerts unless it's production (staging and production are both on
 * mainnet, and every deployment may alert the same chat).
 */
export const placeOf = (webOrigin: string, cluster: string) => {
  const host = URL.canParse(webOrigin) ? new URL(webOrigin).host : webOrigin
  const name = host === "luckout.wtf" || host === "www.luckout.wtf"
    ? undefined
    : host.startsWith("staging.")
    ? "Staging"
    : host
  return name === undefined
    ? cluster === "mainnet" ? undefined : cluster
    : cluster === "mainnet"
    ? name
    : `${name}, ${cluster}`
}

/**
 * An alert as Telegram HTML with its buttons. `name` is how the admin in `by` is shown; `place` tags any deployment
 * but production; buttons to the web app only off localhost, where Telegram takes their links.
 */
export const render = (
  a: Alert,
  o: {
    readonly name?: string | undefined
    readonly place?: string | undefined
    readonly web: string
    readonly cluster: string
  }
) => {
  const code = (v: string) => /^\S{16,}$/.test(v) ? `<code>${escape(v)}</code>` : escape(v)
  const text = [
    ...(o.place ? [`🧪 <i>${escape(o.place)}</i>`] : []),
    `${MARKS[a.kind]} <b>${escape(a.title)}</b>`,
    "",
    (o.name ? `<b>${escape(o.name)}</b> ` : "") + escape(a.text),
    ...(a.todo ? ["", `<b>What to do:</b> ${escape(a.todo)}`] : []),
    ...(a.details?.length
      ? ["", `<blockquote expandable>${a.details.map(([k, v]) => `${escape(k)}: ${code(v)}`).join("\n")}</blockquote>`]
      : [])
  ].join("\n")
  const explorer = o.cluster === "mainnet" ? "" : o.cluster === "devnet" ? "?cluster=devnet" : undefined
  const pages = /^https:\/\//.test(o.web) && !/localhost|127\.0\.0\.1/.test(o.web)
  const buttons = (a.links ?? []).flatMap((l) => {
    const url = "tx" in l
      ? explorer === undefined ? undefined : `https://solscan.io/tx/${l.tx}${explorer}`
      : "account" in l
      ? explorer === undefined ? undefined : `https://solscan.io/account/${l.account}${explorer}`
      : pages
      ? `${o.web}${l.page}`
      : undefined
    return url ? [{ text: l.label, url }] : []
  })
  const rows = buttons.reduce<Array<Array<{ text: string; url: string }>>>(
    (r, b, i) => (i % 2 === 0 ? r.push([b]) : r.at(-1)!.push(b), r),
    []
  )
  return { text, ...(rows.length ? { reply_markup: { inline_keyboard: rows } } : {}) }
}

/** When an admin alert Telegram didn't take is sent again: about half an hour in all. */
export const ADMIN_RETRY_AFTER = [
  "5 seconds",
  "15 seconds",
  "1 minute",
  "3 minutes",
  "5 minutes",
  "10 minutes",
  "10 minutes"
] as const

/** The admin panel's Purchases list, showing one checkout's cards (or one card, by its id). */
export const purchasePage = (id: string) => `/admin/purchases?q=${encodeURIComponent(id)}`

/**
 * Operator alerts and customer notices. Alerts are logged; with TELEGRAM_BOT_TOKEN set,
 * admin alerts also go to ALERT_TELEGRAM_CHAT_ID and customer notices to their linked chat. Every message sent is
 * recorded, with what Telegram answered (ChatRecord.ts).
 */
export class Alerts extends Context.Service<Alerts, {
  /**
   * Something a human should hear about. The same alert is logged and sent at most once an hour. One Telegram didn't
   * take (no answer, rate-limited, its own failure) is sent again in the background (ADMIN_RETRY_AFTER).
   */
  admin(alert: Alert): Effect.Effect<void>
  /**
   * A short notice to the customer's linked Telegram chat, if any. Never Redemption Data. False only when
   * it's worth sending again: Telegram didn't answer, rate-limited us or failed itself. `about` names what it's
   * about in the chat record: "checkout:<id>", "swap:<id>".
   */
  customer(accountId: string, text: string, about?: string): Effect.Effect<boolean>
}>()("luckout/Alerts") {
  static readonly layer = Layer.effect(
    Alerts,
    Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient
      const record = yield* ChatRecord
      const token = yield* Config.option(Config.Redacted("TELEGRAM_BOT_TOKEN"))
      const adminChat = yield* Config.option(Config.String("ALERT_TELEGRAM_CHAT_ID"))
      const web = yield* Config.String("WEB_ORIGIN").pipe(Config.withDefault("http://localhost:3000"))
      const cluster = yield* Cluster
      const place = placeOf(web, cluster)
      // Retries run past the call that raised the alert, until the server stops.
      const scope = yield* Effect.scope

      /**
       * "sent" once Telegram took the message; "retry" when it didn't answer, rate-limited us or failed itself;
       * "refused" for the rest (a chat that blocked the bot, or HTML it couldn't read), or with no bot. A failure
       * logs its HTTP status only: the URL holds the bot token.
       */
      const telegram = (
        chatId: string | number,
        message: { readonly text: string; readonly parse_mode?: "HTML"; readonly reply_markup?: unknown },
        meta: { readonly accountId?: string; readonly about?: string | undefined } = {}
      ): Effect.Effect<"sent" | "retry" | "refused"> =>
        Option.isNone(token)
          ? Effect.succeed("refused")
          : Effect.gen(function*() {
            const payload = { chat_id: chatId, ...message, link_preview_options: { is_disabled: true } }
            const done = yield* record.sending({ method: "sendMessage", chatId: String(chatId), payload, ...meta })
            return yield* Effect.tryPromise({
              try: async () => {
                const res = await fetch(`https://api.telegram.org/bot${Redacted.value(token.value)}/sendMessage`, {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify(payload),
                  signal: AbortSignal.timeout(10_000)
                })
                const body = await res.json().catch(() => ({})) as {
                  result?: { message_id?: number }
                  description?: string
                }
                return { status: res.status, body }
              },
              // Only the error's kind: its message can carry the URL, and the URL holds the token.
              catch: (e) => `no response (${e instanceof Error ? e.name : typeof e})`
            }).pipe(
              Effect.tap(({ status, body }) =>
                done(
                  status >= 200 && status < 300
                    ? { sent: true, messageId: body.result?.message_id }
                    : { sent: false, error: `${status} ${body.description ?? ""}`.trim() }
                )
              ),
              Effect.flatMap(({ status }) =>
                status >= 200 && status < 300
                  ? Effect.succeed("sent" as const)
                  : Effect.as(
                    Effect.logError("alert delivery failed", `HTTP ${status}`),
                    status === 429 || status >= 500 ? ("retry" as const) : ("refused" as const)
                  )
              ),
              Effect.catch((why: string) =>
                Effect.andThen(
                  done({ sent: false, error: why }),
                  Effect.as(Effect.logError("alert delivery failed", why), "retry" as const)
                )
              )
            )
          })

      /** An admin by their Telegram name if they linked one ("@hrsh22"), else a short address. */
      const nameOf = (by: string) =>
        sql<{ telegram_name: string }>`SELECT telegram_name FROM telegram_links WHERE account_id = ${by}`.pipe(
          Effect.map(([r]) =>
            !r?.telegram_name
              ? short(by)
              : /^[A-Za-z0-9_]{5,32}$/.test(r.telegram_name)
              ? `@${r.telegram_name}`
              : r.telegram_name
          ),
          Effect.orElseSucceed(() => short(by))
        )

      // ponytail: in-memory dedupe, resets on restart; fine for one process.
      const DEDUPE_MS = 60 * 60_000
      const lastSent = new Map<string, number>()
      const admin = (alert: Alert) =>
        Effect.gen(function*() {
          const line = plain(alert)
          const now = Date.now()
          for (const [t, at] of lastSent) if (at <= now - DEDUPE_MS) lastSent.delete(t)
          // A watcher raises the same alert every minute while its cause lasts: it's logged once an hour too,
          // so the log shows what else happened.
          if (lastSent.has(line)) return
          yield* Effect.logError(`ALERT${place ? ` [${place}]` : ""} ${line}`)
          // Held while sending and retrying, so the same alert isn't sent twice; only a delivered one counts.
          lastSent.set(line, now)
          if (Option.isNone(adminChat)) return
          const chat = adminChat.value
          const name = alert.by === undefined ? undefined : yield* nameOf(alert.by)
          const shown = render(alert, { name, place, web, cluster })
          const send = Effect.gen(function*() {
            const sent = yield* telegram(chat, { ...shown, parse_mode: "HTML" })
            // HTML or a button Telegram wouldn't take: the same alert as plain text, so it still arrives.
            return sent !== "refused" ? sent : yield* telegram(chat, {
              text: `${place ? `🧪 ${place}\n` : ""}${MARKS[alert.kind]} ${plain(alert, name)}`
            })
          })
          const first = yield* send
          if (first === "sent") return
          if (first === "refused") return void lastSent.delete(line)
          // Telegram didn't take it: again a little later, then less often, for about half an hour. An alert said once
          // (a withdrawal, a refused payment) has no next time to be raised again.
          yield* Effect.forkIn(
            Effect.gen(function*() {
              for (const wait of ADMIN_RETRY_AFTER) {
                yield* Effect.sleep(wait)
                const again = yield* send
                if (again === "sent") return
                if (again === "refused") break
              }
              lastSent.delete(line)
              yield* Effect.logError("alert never delivered", line)
            }),
            scope
          )
        })

      const customer = (accountId: string, text: string, about?: string) =>
        // As text: Postgres hands a BIGINT back as a BigInt, which JSON (and so the Telegram call) can't carry.
        sql<{ chat_id: string }>`SELECT chat_id::text AS chat_id FROM telegram_links WHERE account_id = ${accountId}`
          .pipe(
            Effect.flatMap((rows) =>
              rows[0] ? telegram(rows[0].chat_id, { text }, { accountId, about }) : Effect.succeed("refused" as const)
            ),
            Effect.map((d) => d !== "retry"),
            // Our own database failing isn't Telegram's: no retry loop over it.
            Effect.orElseSucceed(() => true)
          )

      return Alerts.of({ admin, customer })
    })
  )
}
