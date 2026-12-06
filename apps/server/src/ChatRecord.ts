import { ADMIN_LIST_LIMIT, AdminChat, AdminChatEntry, AdminChatLog, AdminProof, NotFound } from "@luckout/api"
import { Context, Effect, FiberSet, Layer, Option, Schedule } from "effect"
import { SqlClient } from "effect/sql"
import type { Transformer } from "grammy"
import { gunzipSync, gzipSync } from "node:zlib"
import type { KeptCompletion } from "./Agent.ts"
import type { Attested } from "./Attestation.ts"
import { SealKey, sealBytesWith, sealWith, unsealBytesWith, unsealWith } from "./Seal.ts"

// The chat record (ADR-0019): everything that comes into a private chat with the bot, everything the server shows in
// one, and every completion of the Agent's model with what proves it. The text is sealed under REDEMPTION_KEY; without
// the key nothing is recorded but the TEE checks, which hold nothing secret. Kept for a year, after an unlink too.

/** How long the record keeps messages and completions. */
export const KEEP_DAYS = 365

/** Bot API calls that show nothing in a chat: everything else the bot calls is recorded. */
const NOT_SHOWN = new Set([
  "getUpdates",
  "getMe",
  "getFile",
  "getChat",
  "sendChatAction",
  "setWebhook",
  "deleteWebhook",
  "getWebhookInfo",
  "setMyCommands",
  "getMyCommands",
  "deleteMyCommands",
  "logOut",
  "close"
])

/** A call about to show something in a chat. `accountId` when the caller knows it; else the chat's link says. */
export interface Call {
  readonly method: string
  readonly chatId: string | undefined
  readonly payload: unknown
  readonly accountId?: string | undefined
  readonly about?: string | undefined
}

/** What Telegram answered: taken (with the message's id, when it made one), or why not. */
export type Outcome = { readonly sent: true; readonly messageId?: number | undefined } | {
  readonly sent: false
  readonly error: string
}

type Json = Record<string, any>

const nameOf = (from: Json | undefined) =>
  !from
    ? undefined
    : from.username
    ? `@${from.username}`
    : [from.first_name, from.last_name].filter(Boolean).join(" ") || undefined

const CONTENT = ["sticker", "voice", "video", "video_note", "document", "audio", "animation", "contact", "location"]
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).replaceAll("_", " ")
const TAPS: Record<string, string> = { buy: "Buy", email: "Change it", cancel: "Cancel" }

/** An update from a customer, as the record shows it. */
export const describeIncoming = (update: Json): { what: string; text?: string } => {
  const kind = Object.keys(update).find((k) => k !== "update_id") ?? "update"
  const u = update[kind] as Json | undefined
  if (kind === "message" || kind === "edited_message") {
    const m = u ?? {}
    const content = m.photo ? "photo" : CONTENT.find((k) => m[k])
    const text: string | undefined = m.text ?? m.caption ?? m.sticker?.emoji
    const base = content ? capital(content) : text?.startsWith("/") ? "Command" : "Message"
    const what = kind === "edited_message" ? `Edited ${base.toLowerCase()}` : base
    return { what: what + (m.forward_origin ? " (forwarded)" : ""), ...(text ? { text } : {}) }
  }
  if (kind === "callback_query") {
    const [action] = String(u?.data ?? "").split(":")
    return { what: "Tap", text: TAPS[action!] ?? String(u?.data ?? "") }
  }
  if (kind === "my_chat_member") {
    const status = u?.new_chat_member?.status
    return { what: status === "kicked" ? "Blocked the bot" : status === "member" ? "Started the bot" : `Bot ${status}` }
  }
  return { what: capital(kind) }
}

const unhtml = (s: string) =>
  s.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")

/** A call the bot made, as the record shows it. */
export const describeOutgoing = (
  method: string,
  payload: Json
): { what: string; text?: string; buttons?: Array<string> } => {
  const buttons = (payload.reply_markup?.inline_keyboard as Array<Array<{ text: string }>> | undefined)?.flat().map((
    b
  ) => b.text)
  // Our alerts are HTML (Alerts.ts): shown as the text they read as.
  const text = typeof payload.text === "string" && payload.text !== ""
    ? { text: payload.parse_mode === "HTML" ? unhtml(payload.text) : payload.text }
    : {}
  const shown = buttons?.length ? { buttons } : {}
  switch (method) {
    case "sendMessage":
      return { what: "Message", ...text, ...shown }
    case "editMessageText":
      return { what: "Edited a message", ...text, ...shown }
    case "editMessageReplyMarkup":
      return buttons?.length ? { what: "Changed the buttons", ...shown } : { what: "Took the buttons off" }
    case "answerCallbackQuery":
      return { what: "Answered the tap", ...text }
    default:
      return { what: method, ...text, ...shown }
  }
}

/** One completion as the record shows it: the model's reply, or the tools it called. */
export const describeCompletion = (response: string): { what: string; text?: string } => {
  try {
    const message = (JSON.parse(response) as Json).choices?.[0]?.message as Json | undefined
    const calls = (message?.tool_calls ?? []) as Array<{ function?: { name: string; arguments: string } }>
    if (calls.length > 0) {
      return {
        what: "Tool calls",
        text: calls.map((c) => `${c.function?.name}(${c.function?.arguments ?? ""})`).join("\n")
      }
    }
    return { what: "Reply", ...(message?.content ? { text: String(message.content) } : {}) }
  } catch {
    return { what: "Completion" }
  }
}

/** What's older than KEEP_DAYS goes, but a TEE check that proves a kept completion stays. Run once a day. */
export const forgetOld = Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  yield* sql`DELETE FROM telegram_messages WHERE at < now() - ${KEEP_DAYS} * interval '1 day'`
  yield* sql`DELETE FROM agent_completions WHERE at < now() - ${KEEP_DAYS} * interval '1 day'`
  yield* sql`DELETE FROM agent_attestations a WHERE checked_at < now() - ${KEEP_DAYS} * interval '1 day'
    AND NOT EXISTS (SELECT 1 FROM agent_completions c WHERE c.attestation = a.nonce
                    OR (a.report IS NOT NULL AND a.keys @> jsonb_build_array(c.signer)))`
})

const iso = (d: Date | string) => new Date(d).toISOString()
const isInteger = (s: string) => /^-?\d{1,20}$/.test(s)

export class ChatRecord extends Context.Service<ChatRecord, {
  /** An update from a private chat, recorded before the bot handles it. */
  incoming(update: Json): Effect.Effect<void>
  /** A call about to show something in a chat. Then the effect it returns records what Telegram answered. */
  sending(call: Call): Effect.Effect<(outcome: Outcome) => Effect.Effect<void>>
  /** For grammY (`bot.api.config.use`): every call the bot makes that shows something in a chat, with its answer. */
  readonly calls: Transformer
  /** One completion of the Agent's model for `accountId`, and what checking its signature found. */
  completion(accountId: string, c: KeptCompletion): Effect.Effect<void>
  /** One check of the Agent's TEE, with NEAR AI's report when there is one. */
  attestation(a: Attested, report?: string): Effect.Effect<void>
  readonly chats: Effect.Effect<ReadonlyArray<AdminChat>>
  chat(chatId: string, before?: string): Effect.Effect<AdminChatLog, NotFound>
  proof(id: string): Effect.Effect<AdminProof, NotFound>
}>()("luckout/ChatRecord") {
  static readonly layer = Layer.effect(
    ChatRecord,
    Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient
      const key = yield* SealKey
      if (Option.isNone(key)) yield* Effect.logWarning("REDEMPTION_KEY not set: Telegram chats aren't recorded")
      const run = yield* FiberSet.makeRuntimePromise()
      /** Recording never stops a message: a failure is logged, and the chat goes on. */
      const quietly = <A>(what: string, e: Effect.Effect<A, unknown>) =>
        e.pipe(Effect.asVoid, Effect.catchCause((cause) => Effect.logError(`chat record: ${what} failed`, cause)))

      const sealBody = (chatId: string | undefined, body: unknown) =>
        Option.map(key, (k) => sealWith(k, `telegram:${chatId ?? ""}`, body))
      const openBody = (chatId: string | null, sealed: string): Json | undefined => {
        if (Option.isNone(key)) return undefined
        try {
          return unsealWith(key.value, `telegram:${chatId ?? ""}`, sealed) as Json
        } catch {
          return undefined
        }
      }
      const sealText = (aad: string, text: string) =>
        Option.map(key, (k) => sealBytesWith(k, aad, gzipSync(Buffer.from(text))))
      const openText = (aad: string, sealed: Uint8Array) => {
        if (Option.isNone(key)) return undefined
        try {
          return gunzipSync(unsealBytesWith(key.value, aad, sealed)).toString()
        } catch {
          return undefined
        }
      }

      /** A tap's chat, by the tap's id, until the bot answers it: answerCallbackQuery doesn't say. */
      const taps = new Map<string, { chat: string; at: number }>()

      const incoming = (update: Json) => {
        const kind = Object.keys(update).find((k) => k !== "update_id") ?? "update"
        const u = (update[kind] ?? {}) as Json
        const chat = u.chat?.id ?? u.message?.chat?.id ?? u.from?.id
        const chatId = chat === undefined ? undefined : String(chat)
        const from = u.from?.id === undefined ? null : String(u.from.id)
        if (kind === "callback_query" && chatId) {
          const now = Date.now()
          for (const [id, t] of taps) if (t.at < now - 10 * 60_000) taps.delete(id)
          taps.set(String(u.id), { chat: chatId, at: now })
        }
        const messageId = u.message_id ?? u.message?.message_id ?? null
        return Option.match(sealBody(chatId, update), {
          onNone: () => Effect.void,
          onSome: (body) =>
            quietly(
              "an incoming update",
              sql`INSERT INTO telegram_messages (chat_id, account_id, incoming, kind, message_id, body)
                VALUES (${chatId ?? null}, (SELECT account_id FROM telegram_links WHERE telegram_user_id = ${from}),
                        true, ${kind}, ${messageId}, ${body})`
            )
        })
      }

      const sending = (c: Call) =>
        Option.match(sealBody(c.chatId, c.payload), {
          onNone: () => Effect.succeed((_: Outcome) => Effect.void),
          onSome: (body) =>
            sql<
              { id: string }
            >`INSERT INTO telegram_messages (chat_id, account_id, incoming, kind, message_id, body, about)
              VALUES (${c.chatId ?? null}, ${
                c.accountId ?? sql`(SELECT account_id FROM telegram_links WHERE chat_id = ${c.chatId ?? null} LIMIT 1)`
              }, false, ${c.method}, ${(c.payload as Json)?.message_id ?? null}, ${body}, ${c.about ?? null})
              RETURNING id::text AS id`.pipe(
              Effect.map(([row]) => (o: Outcome) =>
                quietly(
                  "a send's outcome",
                  sql`UPDATE telegram_messages
                    SET outcome = ${o.sent ? "sent" : "failed"}, error = ${o.sent ? null : o.error},
                        message_id = COALESCE(${o.sent ? o.messageId ?? null : null}, message_id)
                    WHERE id = ${row!.id}`
                )
              ),
              Effect.catchCause((cause) =>
                Effect.as(Effect.logError("chat record: a send failed to record", cause), (_: Outcome) => Effect.void)
              )
            )
        })

      const calls: Transformer = async (prev, method, payload, signal) => {
        if (NOT_SHOWN.has(method)) return prev(method, payload, signal)
        const p = payload as Json
        const chatId = p.chat_id !== undefined
          ? String(p.chat_id)
          : typeof p.callback_query_id === "string"
          ? taps.get(p.callback_query_id)?.chat
          : undefined
        if (method === "answerCallbackQuery") taps.delete(String(p.callback_query_id))
        const done = await run(sending({ method, chatId, payload }))
        let res: Awaited<ReturnType<typeof prev>>
        try {
          res = await prev(method, payload, signal)
        } catch (e) {
          // grammY's own errors name the method, never the token; only the kind is kept, as elsewhere.
          await run(done({ sent: false, error: `no answer (${e instanceof Error ? e.name : typeof e})` }))
          throw e
        }
        const result = res.ok ? res.result as Json | true : undefined
        await run(done(
          res.ok
            ? { sent: true, messageId: typeof result === "object" ? result?.message_id : undefined }
            : { sent: false, error: `${res.error_code} ${res.description}` }
        ))
        return res
      }

      const completion = (accountId: string, c: KeptCompletion) =>
        Option.match(
          Option.all([
            sealText(`completion:${c.id}:request`, c.request),
            sealText(`completion:${c.id}:response`, c.response)
          ]),
          {
            onNone: () => Effect.void,
            onSome: ([request, response]) =>
              quietly(
                "a completion",
                sql`INSERT INTO agent_completions (id, account_id, chat_id, request, response, verified, signature, signer, attestation)
                VALUES (${c.id}, ${accountId}, (SELECT chat_id FROM telegram_links WHERE account_id = ${accountId}),
                        ${request}, ${response}, ${c.verdict.ok},
                        ${c.verdict.signature ? JSON.stringify(c.verdict.signature) : null}::jsonb,
                        ${c.verdict.signer ?? null}, ${c.verdict.attestation ?? null})
                ON CONFLICT (id) DO NOTHING`
              )
          }
        )

      const attestation = (a: Attested, report?: string) =>
        quietly(
          "a TEE check",
          Effect.gen(function*() {
            // Model nodes can share one key: each key once.
            const keys = [...new Set([...a.modelKeys, a.gatewayKey])]
            // The report is the evidence for its keys: kept when one of them has none yet.
            const covered = a.ok && report
              ? new Set(
                (yield* sql<
                  { keys: Array<string> }
                >`SELECT keys FROM agent_attestations WHERE ok AND report IS NOT NULL`)
                  .flatMap((r) => r.keys)
              )
              : undefined
            const evidence = covered && keys.some((k) => !covered.has(k)) ? report! : null
            yield* sql`INSERT INTO agent_attestations (nonce, checked_at, model, ok, keys, checks, report)
              VALUES (${a.nonce}, ${new Date(a.checkedAt)}, ${a.model}, ${a.ok}, ${JSON.stringify(keys)}::jsonb,
                      ${JSON.stringify(a.checks)}::jsonb, ${evidence})
              ON CONFLICT (nonce) DO NOTHING`
          })
        )

      yield* quietly("the daily clean-up", Effect.provideService(forgetOld, SqlClient.SqlClient, sql)).pipe(
        Effect.repeat(Schedule.spaced("1 day")),
        Effect.forkScoped
      )

      /** Who a chat is: their latest message's sender, for each chat asked about. */
      const names = (chatIds: ReadonlyArray<string>) =>
        chatIds.length === 0
          ? Effect.succeed(new Map<string, string>())
          : sql<{ chat_id: string; body: string }>`
              SELECT DISTINCT ON (chat_id) chat_id::text AS chat_id, body FROM telegram_messages
              WHERE incoming AND chat_id::text IN ${sql.in(chatIds)} ORDER BY chat_id, id DESC`.pipe(
            Effect.map((rows) =>
              new Map(rows.flatMap((r) => {
                const update = openBody(r.chat_id, r.body)
                const kind = update && Object.keys(update).find((k) => k !== "update_id")
                const name = kind ? nameOf(update[kind]?.from) : undefined
                return name ? [[r.chat_id, name] as const] : []
              }))
            )
          )

      const chats = Effect.gen(function*() {
        const rows = yield* sql<
          { chat_id: string; messages: number; failed: number; last_at: Date | string; account_id: string | null }
        >`
          SELECT chat_id::text AS chat_id, count(*)::int AS messages,
                 count(*) FILTER (WHERE NOT incoming AND outcome IS DISTINCT FROM 'sent')::int AS failed,
                 max(at) AS last_at,
                 (array_agg(account_id ORDER BY id DESC) FILTER (WHERE account_id IS NOT NULL))[1] AS account_id
          FROM telegram_messages WHERE chat_id IS NOT NULL
          GROUP BY chat_id ORDER BY max(at) DESC LIMIT ${ADMIN_LIST_LIMIT}`
        const named = yield* names(rows.map((r) => r.chat_id))
        return rows.map((r) =>
          new AdminChat({
            chatId: r.chat_id,
            ...(r.account_id ? { accountId: r.account_id } : {}),
            ...(named.has(r.chat_id) ? { name: named.get(r.chat_id)! } : {}),
            messages: r.messages,
            failed: r.failed,
            lastAt: iso(r.last_at)
          })
        )
      }).pipe(Effect.orDie)

      const chat = (chatId: string, before?: string) =>
        !isInteger(chatId) || (before !== undefined && !isInteger(before))
          ? Effect.fail(new NotFound())
          : Effect.gen(function*() {
            const rows = yield* sql<{
              id: string
              at: Date | string
              incoming: boolean
              kind: string
              message_id: string | null
              body: string
              outcome: string | null
              error: string | null
              about: string | null
              account_id: string | null
            }>`
              SELECT id::text AS id, at, incoming, kind, message_id::text AS message_id, body, outcome, error, about, account_id
              FROM telegram_messages
              WHERE chat_id = ${chatId} AND (${before ?? null}::bigint IS NULL OR id < ${before ?? null}::bigint)
              ORDER BY id DESC LIMIT ${ADMIN_LIST_LIMIT + 1}`
            if (rows.length === 0 && before === undefined) return yield* new NotFound()
            const shown = rows.slice(0, ADMIN_LIST_LIMIT)
            const more = rows.length > ADMIN_LIST_LIMIT
            // The model's completions from the same stretch of the chat.
            const [upTo] = before === undefined
              ? [undefined]
              : yield* sql<{ at: Date | string }>`SELECT at FROM telegram_messages WHERE id = ${before}`
            const from = more ? shown.at(-1)!.at : undefined
            const completions = yield* sql<
              { id: string; at: Date | string; response: Uint8Array; verified: boolean }
            >`
              SELECT id, at, response, verified FROM agent_completions
              WHERE chat_id = ${chatId}
                AND (${from === undefined ? null : new Date(from)}::timestamptz IS NULL OR at >= ${
                  from === undefined ? null : new Date(from)
                }::timestamptz)
                AND (${upTo ? new Date(upTo.at) : null}::timestamptz IS NULL OR at < ${
                  upTo ? new Date(upTo.at) : null
                }::timestamptz)
              ORDER BY at`
            const messages = shown.toReversed().map((r) => {
              const body = openBody(chatId, r.body) ?? {}
              const seen = r.incoming ? describeIncoming(body) : describeOutgoing(r.kind, body)
              return new AdminChatEntry({
                key: `m${r.id}`,
                at: iso(r.at),
                from: r.incoming ? "customer" : "bot",
                ...seen,
                ...(r.message_id ? { messageId: Number(r.message_id) } : {}),
                ...(!r.incoming && r.outcome ? { delivered: r.outcome === "sent" } : {}),
                ...(r.error ? { error: r.error } : {}),
                ...(r.about ? { about: r.about } : {})
              })
            })
            const model = completions.map((c) => {
              const response = openText(`completion:${c.id}:response`, c.response)
              return new AdminChatEntry({
                key: `c${c.id}`,
                at: iso(c.at),
                from: "model",
                ...(response === undefined ? { what: "Completion" } : describeCompletion(response)),
                verified: c.verified,
                completionId: c.id
              })
            })
            // Oldest first; what was recorded in the same millisecond stays in the order it was recorded.
            const entries = [...messages, ...model].sort((a, b) => a.at.localeCompare(b.at))
            const named = yield* names([chatId])
            const accountId = rows.find((r) => r.account_id)?.account_id
            return new AdminChatLog({
              chatId,
              ...(accountId ? { accountId } : {}),
              ...(named.has(chatId) ? { name: named.get(chatId)! } : {}),
              entries,
              ...(more ? { older: shown.at(-1)!.id } : {})
            })
          }).pipe(Effect.catchTag("SqlError", Effect.die))

      const proof = (id: string) =>
        !/^[\w.:-]{1,200}$/.test(id)
          ? Effect.fail(new NotFound())
          : Effect.gen(function*() {
            const [c] = yield* sql<{
              id: string
              at: Date | string
              account_id: string
              chat_id: string | null
              request: Uint8Array
              response: Uint8Array
              verified: boolean
              signature: { text: string; signature: string } | null
              signer: string | null
              attestation: string | null
            }>`
              SELECT id, at, account_id, chat_id::text AS chat_id, request, response, verified, signature, signer, attestation
              FROM agent_completions WHERE id = ${id}`
            const request = c && openText(`completion:${c.id}:request`, c.request)
            const response = c && openText(`completion:${c.id}:response`, c.response)
            if (!c || request === undefined || response === undefined) return yield* new NotFound()
            const [a] = c.attestation
              ? yield* sql<
                {
                  nonce: string
                  checked_at: Date | string
                  model: string
                  ok: boolean
                  checks: Array<{ name: string; ok: boolean }>
                }
              >`SELECT nonce, checked_at, model, ok, checks FROM agent_attestations WHERE nonce = ${c.attestation}`
              : []
            const [e] = c.signer
              ? yield* sql<{ nonce: string; checked_at: Date | string; report: string }>`
                  SELECT nonce, checked_at, report FROM agent_attestations
                  WHERE report IS NOT NULL AND keys @> jsonb_build_array(${c.signer}::text)
                  ORDER BY checked_at LIMIT 1`
              : []
            return new AdminProof({
              id: c.id,
              at: iso(c.at),
              accountId: c.account_id,
              ...(c.chat_id ? { chatId: c.chat_id } : {}),
              verified: c.verified,
              request,
              response,
              ...(c.signature ? { signature: { text: c.signature.text, signature: c.signature.signature } } : {}),
              ...(c.signer ? { signer: c.signer } : {}),
              ...(a
                ? {
                  attestation: {
                    nonce: a.nonce,
                    checkedAt: iso(a.checked_at),
                    model: a.model,
                    ok: a.ok,
                    checks: a.checks
                  }
                }
                : {}),
              ...(e ? { evidence: { nonce: e.nonce, checkedAt: iso(e.checked_at), report: e.report } } : {})
            })
          }).pipe(Effect.catchTag("SqlError", Effect.die))

      return ChatRecord.of({ incoming, sending, calls, completion, attestation, chats, chat, proof })
    })
  )
}
