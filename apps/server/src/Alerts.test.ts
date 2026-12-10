import { ConfigProvider, Effect, Layer, Logger } from "effect"
import { TestClock } from "effect/testing"
import assert from "node:assert/strict"
import { test } from "node:test"
import { ADMIN_RETRY_AFTER, type Alert, Alerts, placeOf } from "./Alerts.ts"
import { ChatRecord, describeOutgoing } from "./ChatRecord.ts"
import { DbMemory } from "./Db.ts"
import { SqlClient } from "effect/sql"

// Telegram is faked at fetch: each call takes the next answer (an HTTP status, or "down" for no answer).
const TOKEN = "123456:not-a-real-token"

/** Alerts with Telegram faked at fetch, each call taking the next answer (an HTTP status, or "down" for no answer). */
const fakeTelegram = (answers: Array<number | "down">) => {
  const sent: Array<string> = []
  const logs: Array<string> = []
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)).text)
    const a = answers.shift() ?? 200
    if (a === "down") throw new TypeError(`fetch failed: https://api.telegram.org/bot${TOKEN}/sendMessage`)
    return new Response("{}", { status: a })
  }) as typeof fetch
  const layer = Alerts.layer.pipe(
    Layer.provideMerge(ChatRecord.layer),
    Layer.provide(DbMemory),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnv({
          env: { TELEGRAM_BOT_TOKEN: TOKEN, ALERT_TELEGRAM_CHAT_ID: "42", SOLANA_CLUSTER: "localnet" }
        })
      )
    ),
    Layer.provideMerge(Logger.layer([Logger.make((o) => void logs.push(JSON.stringify(o.message)))]))
  )
  const run = <A>(body: Effect.Effect<A, never, Alerts>) =>
    Effect.runPromise(body.pipe(Effect.provide(layer), Effect.provide(TestClock.layer())))
      .finally(() => void (globalThis.fetch = realFetch))
  return { sent, logs, run }
}
/** Lets a retry's fetch (a real promise) finish after the test clock wakes it. */
const settle = Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)))
const empty: Alert = { kind: "urgent", title: "The treasury is empty", text: "Nothing is left in it." }

test("an alert Telegram didn't take is sent again in the background until it arrives; then not again within the hour", async () => {
  const { sent, logs, run } = fakeTelegram(["down", 500, 200])
  const r = await run(Effect.gen(function*() {
    const alerts = yield* Alerts
    yield* alerts.admin(empty)
    const first = sent.length
    // Raised again while it's being retried: still one alert.
    yield* alerts.admin(empty)
    yield* TestClock.adjust("5 seconds")
    yield* settle
    const second = sent.length
    yield* TestClock.adjust("15 seconds")
    yield* settle
    const third = sent.length
    yield* alerts.admin(empty)
    return { first, second, third, later: sent.length }
  }))
  assert.deepEqual(r, { first: 1, second: 2, third: 3, later: 3 }, "no answer, a 500, then delivered; not repeated")
  assert.equal(logs.filter((l) => l.includes("alert delivery failed")).length, 2)
  assert.ok(logs.some((l) => l.includes("HTTP 500")))
  assert.ok(logs.some((l) => l.includes("no response (TypeError)")), "says what kind of failure, never its message")
  assert.ok(!logs.some((l) => l.includes(TOKEN) || l.includes("api.telegram.org")), "never the token or the URL")
})

test("an alert Telegram never takes is tried for about half an hour, logged as never delivered, then sent anew when raised", async () => {
  const { sent, logs, run } = fakeTelegram(Array.from({ length: 1 + ADMIN_RETRY_AFTER.length }, () => 502))
  const r = await run(Effect.gen(function*() {
    const alerts = yield* Alerts
    yield* alerts.admin(empty)
    for (const wait of ADMIN_RETRY_AFTER) {
      yield* TestClock.adjust(wait)
      yield* settle
    }
    const tries = sent.length
    yield* alerts.admin(empty)
    return { tries, raisedAgain: sent.length }
  }))
  assert.deepEqual(r, { tries: 1 + ADMIN_RETRY_AFTER.length, raisedAgain: 2 + ADMIN_RETRY_AFTER.length })
  assert.ok(logs.some((l) => l.includes("alert never delivered")))
})

test("an alert Telegram refuses outright (a bot removed from the chat) isn't retried", async () => {
  const { sent, run } = fakeTelegram([403, 403])
  await run(Effect.gen(function*() {
    const alerts = yield* Alerts
    yield* alerts.admin(empty)
    yield* TestClock.adjust("1 hour")
    yield* settle
  }))
  assert.equal(sent.length, 2, "as HTML, then as plain text; nothing after")
})

test("a customer notice reaches their linked chat (Postgres hands a BIGINT chat id back as a BigInt)", async () => {
  const bodies: Array<{ chat_id: unknown; text: string }> = []
  const logs: Array<string> = []
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)))
    return new Response("{}", { status: 200 })
  }) as typeof fetch
  try {
    await Effect.runPromise(
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO telegram_links (telegram_user_id, account_id, chat_id) VALUES (900304486, 'alice.near', 900304486)`
        const alerts = yield* Alerts
        yield* alerts.customer("alice.near", "Your $2.50 Top-Up is in your Luckout balance.")
        yield* alerts.customer("nobody.near", "not linked: nothing is sent")
      }).pipe(Effect.provide(Alerts.layer.pipe(
        Layer.provideMerge(ChatRecord.layer),
        Layer.provideMerge(DbMemory),
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({ env: { TELEGRAM_BOT_TOKEN: TOKEN, SOLANA_CLUSTER: "localnet" } })
          )
        ),
        Layer.provideMerge(Logger.layer([Logger.make((o) => void logs.push(JSON.stringify(o.message)))]))
      )))
    )
  } finally {
    globalThis.fetch = realFetch
  }
  assert.deepEqual(logs.filter((l) => l.includes("failed")), [])
  // Sent as text, the form that survives the real Postgres driver (this in-memory one returns a number).
  assert.deepEqual(bodies.map((b) => [b.chat_id, b.text]), [[
    "900304486",
    "Your $2.50 Top-Up is in your Luckout balance."
  ]])
})

test("a customer notice is worth sending again only when Telegram didn't answer, rate-limited us or failed itself", async () => {
  const answers: Array<number | "down"> = ["down", 500, 429, 403, 200]
  const realFetch = globalThis.fetch
  globalThis.fetch = (async () => {
    const a = answers.shift() ?? 200
    if (a === "down") throw new TypeError("fetch failed")
    return new Response("{}", { status: a })
  }) as typeof fetch
  try {
    const r = await Effect.runPromise(
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO telegram_links (telegram_user_id, account_id, chat_id) VALUES (1, 'alice.near', 1)`
        const alerts = yield* Alerts
        const out: Array<boolean> = []
        for (let i = 0; i < 5; i++) out.push(yield* alerts.customer("alice.near", "hi"))
        out.push(yield* alerts.customer("nobody.near", "not linked"))
        return out
      }).pipe(Effect.provide(Alerts.layer.pipe(
        Layer.provideMerge(ChatRecord.layer),
        Layer.provideMerge(DbMemory),
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({ env: { TELEGRAM_BOT_TOKEN: TOKEN, SOLANA_CLUSTER: "localnet" } })
          )
        ),
        Layer.provideMerge(Logger.layer([]))
      )))
    )
    // down, 500, 429: again later. 403 (blocked the bot): give up. 200: sent. Not linked: nothing to send.
    assert.deepEqual(r, [false, false, false, true, true, true])
  } finally {
    globalThis.fetch = realFetch
  }
})

/** Sends `alerts` through the real Alerts on `env`, Telegram faked at fetch with `answers`; returns what was posted. */
const sendAll = async (
  env: Record<string, string>,
  alerts: ReadonlyArray<Alert>,
  answers: Array<number> = []
): Promise<
  Array<
    {
      text: string
      parse_mode?: string
      reply_markup?: { inline_keyboard: Array<Array<{ text: string; url: string }>> }
    }
  >
> => {
  const bodies: Array<any> = []
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)))
    return new Response("{}", { status: answers.shift() ?? 200 })
  }) as typeof fetch
  try {
    await Effect.runPromise(
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO telegram_links (telegram_user_id, account_id, chat_id, telegram_name)
                   VALUES (7, 'BoWQDLbNBErXnYmXNNvi6kk2Bb1Tdqg4zPmKTB64Wxg9', 7, 'hrsh22')`
        const a = yield* Alerts
        for (const alert of alerts) yield* a.admin(alert)
      }).pipe(Effect.provide(Alerts.layer.pipe(
        Layer.provideMerge(ChatRecord.layer),
        Layer.provideMerge(DbMemory),
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({ env: { TELEGRAM_BOT_TOKEN: TOKEN, ALERT_TELEGRAM_CHAT_ID: "42", ...env } })
          )
        ),
        Layer.provideMerge(Logger.layer([]))
      )))
    )
  } finally {
    globalThis.fetch = realFetch
  }
  return bodies
}

test("an alert reads in plain words: its mark and title, the admin by name, ids folded away, buttons to open", async () => {
  const sent = await sendAll({ WEB_ORIGIN: "https://staging.luckout.wtf", SOLANA_CLUSTER: "mainnet" }, [
    {
      kind: "change",
      title: "Alert line changed",
      by: "BoWQDLbNBErXnYmXNNvi6kk2Bb1Tdqg4zPmKTB64Wxg9",
      text: "set the fee payer's low-balance alert to 0.025 SOL.",
      links: [{ label: "Admin", page: "/admin" }]
    },
    {
      kind: "change",
      title: "Sales stopped",
      by: "8gaYAuX1fF3o5nnF3bLqvC6JXg2V9tGdWcpPq7qQm2Zt",
      text: "stopped sales."
    },
    {
      kind: "urgent",
      title: "Paying <Bitrefill> failed",
      text: "It said: a < b & c.",
      todo: "Top up the Pay Wallet.",
      details: [["Checkout", "9f1c2d3e-0000-4000-8000-000000000001"], ["Error", "HTTP 500"]],
      links: [{ label: "Our payment", tx: "5KxTx" }, { label: "Purchase", page: "/admin/purchases?q=9f1c" }]
    }
  ])
  assert.deepEqual(sent[0], {
    chat_id: "42",
    text:
      "🧪 <i>Staging</i>\n⚙️ <b>Alert line changed</b>\n\n<b>@hrsh22</b> set the fee payer's low-balance alert to 0.025 SOL.",
    reply_markup: { inline_keyboard: [[{ text: "Admin", url: "https://staging.luckout.wtf/admin" }]] },
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true }
  })
  assert.match(sent[1]!.text, /<b>8gaY…m2Zt<\/b> stopped sales\./, "an admin with no Telegram link: a short address")
  assert.equal(
    sent[2]!.text,
    "🧪 <i>Staging</i>\n🔴 <b>Paying &lt;Bitrefill&gt; failed</b>\n\nIt said: a &lt; b &amp; c.\n\n<b>What to do:</b> Top up the Pay Wallet.\n\n" +
      "<blockquote expandable>Checkout: <code>9f1c2d3e-0000-4000-8000-000000000001</code>\nError: HTTP 500</blockquote>"
  )
  assert.deepEqual(sent[2]!.reply_markup!.inline_keyboard, [[
    { text: "Our payment", url: "https://solscan.io/tx/5KxTx" },
    { text: "Purchase", url: "https://staging.luckout.wtf/admin/purchases?q=9f1c" }
  ]])
  // The admin panel's Chats tab shows the alert as it reads, not its HTML.
  assert.equal(
    describeOutgoing("sendMessage", sent[2] as never).text?.split("\n")[1],
    "🔴 Paying <Bitrefill> failed"
  )
})

test("production's alerts carry no tag; others say where they're from, with no links Telegram can't open", async () => {
  assert.equal(placeOf("https://www.luckout.wtf", "mainnet"), undefined)
  assert.equal(placeOf("https://luckout.wtf", "mainnet"), undefined)
  assert.equal(placeOf("https://staging.luckout.wtf", "mainnet"), "Staging")
  assert.equal(placeOf("https://staging.luckout.wtf", "devnet"), "Staging, devnet")
  const [local] = await sendAll({ WEB_ORIGIN: "http://localhost:3000", SOLANA_CLUSTER: "localnet" }, [{
    kind: "warning",
    title: "Purchases are slow",
    text: "1 purchase isn't finished after 15 minutes.",
    links: [{ label: "Purchases", page: "/admin/purchases" }, { label: "Transaction", tx: "5KxTx" }]
  }])
  assert.match(local!.text, /^🧪 <i>localhost:3000, localnet<\/i>\n🟠 <b>Purchases are slow<\/b>/)
  assert.equal(local!.reply_markup, undefined, "no explorer on localnet, and Telegram won't link to localhost")
})

test("an alert Telegram won't take as HTML is sent again as plain text, so it still arrives", async () => {
  const sent = await sendAll(
    { WEB_ORIGIN: "https://www.luckout.wtf", SOLANA_CLUSTER: "mainnet" },
    [{
      kind: "urgent",
      title: "The Telegram bot stopped",
      text: "It answers no one until the server restarts.",
      todo: "Restart the server.",
      details: [["Error", "409 Conflict"]]
    }],
    [400, 200]
  )
  assert.equal(sent.length, 2)
  assert.equal(sent[0]!.parse_mode, "HTML")
  assert.equal(sent[1]!.parse_mode, undefined)
  assert.equal(
    sent[1]!.text,
    "🔴 The Telegram bot stopped: It answers no one until the server restarts. What to do: Restart the server. (Error: 409 Conflict)"
  )
})
