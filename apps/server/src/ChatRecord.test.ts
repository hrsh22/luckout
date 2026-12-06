import { ConfigProvider, Effect, Layer, Logger } from "effect"
import { SqlClient } from "effect/sql"
import { Bot } from "grammy"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import { test } from "node:test"
import { privateKeyToAccount } from "viem/accounts"
import { Alerts } from "./Alerts.ts"
import { replySigned } from "./Attestation.ts"
import { ChatRecord, describeIncoming, describeOutgoing, forgetOld, KEEP_DAYS } from "./ChatRecord.ts"
import { DbMemory } from "./Db.ts"
import { noLinkPreviews, privateOnly } from "./Telegram.ts"

const TOKEN = "123456:not-a-real-token"
const env = { REDEMPTION_KEY: "11".repeat(32), SOLANA_CLUSTER: "localnet", TELEGRAM_BOT_TOKEN: TOKEN }
const layer = Alerts.layer.pipe(
  Layer.provideMerge(ChatRecord.layer),
  Layer.provideMerge(DbMemory),
  Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
  Layer.provide(Logger.layer([]))
)
const run = <A>(e: Effect.Effect<A, unknown, ChatRecord | Alerts | SqlClient.SqlClient>) =>
  Effect.runPromise(Effect.provide(e, layer))
const link = Effect.flatMap(
  SqlClient.SqlClient,
  (sql) =>
    sql`INSERT INTO telegram_links (telegram_user_id, account_id, chat_id, telegram_name) VALUES (101, 'alice', 101, 'Alice')`
)
const from = { id: 101, is_bot: false, first_name: "Alice", username: "alice_tg" }
const chat = { id: 101, type: "private" as const, first_name: "Alice" }
const BLOCKED = { ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" }

/** A bot set up as Telegram.ts sets it up, with Telegram faked: it turns down any message starting with `refused`. */
const makeBot = (record: ChatRecord["Service"], refused: string) => {
  const calls: Array<string> = []
  let messageId = 1
  const bot = new Bot(TOKEN, {
    botInfo: { id: 1, is_bot: true, first_name: "Luckout", username: "luckout_test_bot" } as never,
    client: {
      fetch: (async (url: string, init: { body: string }) => {
        const method = String(url).split("/").at(-1)!
        calls.push(method)
        const text = (JSON.parse(init.body) as { text?: string }).text ?? ""
        if (method === "sendMessage" && text.startsWith(refused)) return new Response(JSON.stringify(BLOCKED))
        const result = method === "sendMessage" ? { message_id: ++messageId, date: 0, chat, text } : true
        return new Response(JSON.stringify({ ok: true, result }))
      }) as never
    }
  })
  bot.api.config.use(record.calls, noLinkPreviews)
  bot.use(privateOnly)
  bot.use(async (ctx, next) => {
    await Effect.runPromise(record.incoming(ctx.update))
    await next()
  })
  return { bot, calls }
}

test("everything in a chat with the bot is recorded both ways, sealed, with what Telegram answered (ADR-0019)", () =>
  run(Effect.gen(function*() {
    yield* link
    const record = yield* ChatRecord
    const sql = yield* SqlClient.SqlClient
    const { bot, calls } = makeBot(record, "Bought")
    bot.on("message:text", async (ctx) => {
      await ctx.replyWithChatAction("typing")
      await ctx.reply("Your $10 card is ready to buy.", {
        reply_markup: {
          inline_keyboard: [[
            { text: "Buy for $10", callback_data: "buy:1" },
            { text: "Cancel", callback_data: "cancel:1" }
          ]]
        }
      })
    })
    bot.callbackQuery(/^buy:/, async (ctx) => {
      await ctx.answerCallbackQuery({ text: "Buying…" })
      await ctx.editMessageReplyMarkup()
      // Telegram turns this one down: they blocked the bot.
      await ctx.reply("Bought: Steam $10, code ABCD-1234.").catch(() => undefined)
    })
    yield* Effect.promise(async () => {
      await bot.handleUpdate({
        update_id: 1,
        message: { message_id: 1, date: 0, chat, from, text: "a $10 steam card" }
      })
      await bot.handleUpdate({
        update_id: 2,
        callback_query: {
          id: "tap-1",
          from,
          chat_instance: "x",
          data: "buy:1",
          message: { message_id: 2, date: 0, chat, text: "Your $10 card is ready to buy." }
        }
      })
      // A group never gets in, so it isn't recorded either.
      await bot.handleUpdate({
        update_id: 3,
        message: { message_id: 1, date: 0, chat: { id: -5, type: "group", title: "g" }, from, text: "hi group" }
      })
    })
    assert.ok(calls.includes("sendChatAction"))

    const log = yield* record.chat("101")
    assert.equal(log.accountId, "alice")
    assert.equal(log.name, "@alice_tg")
    assert.deepEqual(
      log.entries.map((e) => [e.from, e.what, e.text, e.buttons, e.delivered, e.error, e.messageId]),
      [
        ["customer", "Message", "a $10 steam card", undefined, undefined, undefined, 1],
        ["bot", "Message", "Your $10 card is ready to buy.", ["Buy for $10", "Cancel"], true, undefined, 2],
        ["customer", "Tap", "Buy", undefined, undefined, undefined, 2],
        ["bot", "Answered the tap", "Buying…", undefined, true, undefined, undefined],
        ["bot", "Took the buttons off", undefined, undefined, true, undefined, 2],
        [
          "bot",
          "Message",
          "Bought: Steam $10, code ABCD-1234.",
          undefined,
          false,
          "403 Forbidden: bot was blocked by the user",
          undefined
        ]
      ],
      "typing… shows nothing, so it isn't recorded; the tap's answer is put in its chat"
    )
    const [listed] = yield* record.chats
    assert.deepEqual(
      [listed?.chatId, listed?.accountId, listed?.name, listed?.messages, listed?.failed],
      ["101", "alice", "@alice_tg", 6, 1]
    )
    assert.equal((yield* record.chats).length, 1, "the group isn't there")
    // At rest, nothing in the chat can be read without REDEMPTION_KEY.
    const stored = (yield* sql<{ body: string }>`SELECT body FROM telegram_messages`).map((r) => r.body)
    for (const body of stored) {
      const bytes = Buffer.from(body, "base64").toString("latin1")
      for (const plain of ["steam", "ABCD-1234", "Buying", "alice_tg"]) assert.ok(!bytes.includes(plain), plain)
    }
  })))

test("a notice is recorded with what it's about, and so is one Telegram never answered", async () => {
  const answers: Array<number | "down"> = [200, "down"]
  const realFetch = globalThis.fetch
  globalThis.fetch = (async () => {
    const a = answers.shift() ?? 200
    if (a === "down") throw new TypeError(`fetch failed: https://api.telegram.org/bot${TOKEN}/sendMessage`)
    return new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }), { status: a })
  }) as typeof fetch
  try {
    await run(Effect.gen(function*() {
      yield* link
      const alerts = yield* Alerts
      assert.equal(yield* alerts.customer("alice", "Your Steam $10 was delivered.", "checkout:co-1"), true)
      assert.equal(yield* alerts.customer("alice", "$5.00 arrived in your Luckout balance."), false)
      const log = yield* (yield* ChatRecord).chat("101")
      assert.deepEqual(log.entries.map((e) => [e.from, e.text, e.delivered, e.messageId, e.error, e.about]), [
        ["bot", "Your Steam $10 was delivered.", true, 7, undefined, "checkout:co-1"],
        ["bot", "$5.00 arrived in your Luckout balance.", false, undefined, "no response (TypeError)", undefined]
      ])
      assert.equal(log.accountId, "alice")
      const errors =
        (yield* (yield* SqlClient.SqlClient)<{ error: string | null }>`SELECT error FROM telegram_messages`)
          .map((r) => r.error ?? "").join(" ")
      assert.ok(!errors.includes(TOKEN) && !errors.includes("api.telegram.org"), "never the token or the URL")
    }))
  } finally {
    globalThis.fetch = realFetch
  }
})

const sha = (s: string) => createHash("sha256").update(s).digest("hex")

test("each completion is kept with what proves it, and the proof checks out from what's kept alone", () =>
  run(Effect.gen(function*() {
    yield* link
    const record = yield* ChatRecord
    const sql = yield* SqlClient.SqlClient
    const node = privateKeyToAccount(`0x${"44".repeat(32)}`)
    const other = privateKeyToAccount(`0x${"55".repeat(32)}`)
    const nodeKey = node.address.toLowerCase()
    const gateway = `0x${"aa".repeat(20)}`
    const check = (nonce: string, keys: Array<string>, at: number, ok = true) => ({
      model: "m/x",
      ok,
      checkedAt: at,
      nonce,
      modelKeys: keys,
      gatewayKey: gateway,
      checks: [{ name: "Gateway: Intel TDX quote verified", ok }]
    })
    // The first check brings its keys' evidence; the next, with the same keys, nothing new; a third with a new key does.
    // A failed check's report proves nothing.
    yield* record.attestation(check("n1", [nodeKey], 1_000), '{"report":1}')
    yield* record.attestation(check("n2", [nodeKey], 2_000), '{"report":2}')
    yield* record.attestation(check("n3", [nodeKey, other.address.toLowerCase()], 3_000), '{"report":3}')
    yield* record.attestation(check("n4", ["0xbad"], 4_000, false), '{"report":4}')
    yield* record.attestation(check("n5", [nodeKey, nodeKey, nodeKey], 5_000), '{"report":5}')
    assert.deepEqual(
      (yield* sql<
        { nonce: string; report: string | null }
      >`SELECT nonce, report FROM agent_attestations ORDER BY nonce`)
        .map((r) => [r.nonce, r.report]),
      [["n1", '{"report":1}'], ["n2", null], ["n3", '{"report":3}'], ["n4", null], ["n5", null]]
    )
    const [shared] = yield* sql<{ keys: Array<string> }>`SELECT keys FROM agent_attestations WHERE nonce = 'n5'`
    assert.deepEqual(shared?.keys, [nodeKey, gateway], "nodes sharing one key list it once")

    yield* record.incoming({ update_id: 1, message: { message_id: 1, date: 0, chat, from, text: "a $10 steam card" } })
    const request = JSON.stringify({ model: "m/x", messages: [{ role: "user", content: "a $10 steam card" }] })
    const response = JSON.stringify({ id: "c1", choices: [{ message: { role: "assistant", content: "Tap Buy." } }] })
    const text = `m/x:${sha(request)}:${sha(response)}`
    const signature = { text, signature: yield* Effect.promise(() => node.signMessage({ message: text })) }
    yield* record.completion("alice", {
      id: "c1",
      request,
      response,
      verdict: { ok: true, signature, signer: nodeKey, attestation: "n2" }
    })
    const proof = yield* record.proof("c1")
    assert.equal(proof.request, request, "the exact bytes")
    assert.equal(proof.response, response)
    assert.equal(proof.chatId, "101")
    assert.equal(proof.attestation?.nonce, "n2", "the check it was verified against")
    assert.deepEqual(proof.evidence, {
      nonce: "n1",
      checkedAt: new Date(1_000).toISOString(),
      report: '{"report":1}'
    }, "the report that first bound its key")
    // Anyone holding the proof can check it: the signature covers exactly these bytes, and recovers to that key.
    const signer = yield* Effect.promise(() =>
      replySigned(proof.signature as typeof signature, proof.request, proof.response, {
        model: "m/x",
        modelKeys: [nodeKey],
        gatewayKey: gateway
      })
    )
    assert.equal(signer, proof.signer)
    assert.equal(
      yield* Effect.promise(() =>
        replySigned(proof.signature as typeof signature, proof.request.replace("$10", "$99"), proof.response, {
          model: "m/x",
          modelKeys: [nodeKey],
          gatewayKey: gateway
        })
      ),
      false,
      "an altered request doesn't"
    )
    const [stored] = yield* sql<{ request: Uint8Array }>`SELECT request FROM agent_completions`
    assert.ok(!Buffer.from(stored!.request).toString("latin1").includes("steam"), "sealed at rest")
    // In the chat, between what came in and what went out.
    const log = yield* record.chat("101")
    assert.deepEqual(log.entries.map((e) => [e.from, e.what, e.text, e.verified, e.completionId]), [
      ["customer", "Message", "a $10 steam card", undefined, undefined],
      ["model", "Reply", "Tap Buy.", true, "c1"]
    ])
  })))

test("a year on, the record forgets a chat, but keeps a TEE check that proves a completion it still holds", () =>
  run(Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const old = new Date(Date.now() - (KEEP_DAYS + 1) * 86_400_000)
    const recent = new Date(Date.now() - (KEEP_DAYS - 1) * 86_400_000)
    yield* sql`INSERT INTO telegram_messages (at, chat_id, incoming, kind, body) VALUES
      (${old}, 1, true, 'message', 'x'), (${recent}, 1, true, 'message', 'y')`
    yield* sql`INSERT INTO agent_attestations (nonce, checked_at, model, ok, keys, checks, report) VALUES
      ('evidence', ${old}, 'm', true, '["0xkey"]'::jsonb, '[]'::jsonb, '{}'),
      ('verified-against', ${old}, 'm', true, '["0xkey"]'::jsonb, '[]'::jsonb, NULL),
      ('unused', ${old}, 'm', true, '["0xother"]'::jsonb, '[]'::jsonb, '{}')`
    yield* sql`INSERT INTO agent_completions (id, at, account_id, request, response, verified, signer, attestation) VALUES
      ('gone', ${old}, 'alice', '\\x00', '\\x00', true, '0xother', 'unused'),
      ('kept', ${recent}, 'alice', '\\x00', '\\x00', true, '0xkey', 'verified-against')`
    yield* forgetOld
    assert.deepEqual((yield* sql<{ body: string }>`SELECT body FROM telegram_messages`).map((r) => r.body), ["y"])
    assert.deepEqual((yield* sql<{ id: string }>`SELECT id FROM agent_completions`).map((r) => r.id), ["kept"])
    assert.deepEqual(
      (yield* sql<{ nonce: string }>`SELECT nonce FROM agent_attestations ORDER BY nonce`).map((r) => r.nonce),
      ["evidence", "verified-against"]
    )
  })))

test("what came in reads as the customer sent it", () => {
  const m = (message: object) =>
    describeIncoming({ update_id: 1, message: { message_id: 1, date: 0, chat, ...message } })
  assert.deepEqual(m({ text: "/start" }), { what: "Command", text: "/start" })
  assert.deepEqual(m({ photo: [{}], caption: "this card?" }), { what: "Photo", text: "this card?" })
  assert.deepEqual(m({ text: "send it to me@x.com", forward_origin: {} }), {
    what: "Message (forwarded)",
    text: "send it to me@x.com"
  })
  assert.deepEqual(m({ sticker: { emoji: "👍" } }), { what: "Sticker", text: "👍" })
  assert.deepEqual(m({ voice: {} }), { what: "Voice" })
  assert.deepEqual(describeIncoming({ update_id: 1, edited_message: { text: "a $20 card" } }), {
    what: "Edited message",
    text: "a $20 card"
  })
  assert.deepEqual(
    describeIncoming({ update_id: 1, my_chat_member: { new_chat_member: { status: "kicked" } } }),
    { what: "Blocked the bot" }
  )
  assert.deepEqual(describeIncoming({ update_id: 1, callback_query: { data: "email:9" } }), {
    what: "Tap",
    text: "Change it"
  })
  assert.deepEqual(describeOutgoing("editMessageText", { text: "Done" }), { what: "Edited a message", text: "Done" })
})

// Every message the server sends a chat is recorded (ADR-0019): the bot's calls pass through the record, and the only
// other sender is Alerts, which records each one. A new way to reach Telegram must go through one of them.
test("no message leaves for Telegram unrecorded", () => {
  const dir = new URL("./", import.meta.url)
  const sources = readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && f !== "testing.ts")
  const read = (f: string) => readFileSync(new URL(f, dir), "utf8")
  const reaching = sources.filter((f) => read(f).includes("api.telegram.org"))
  assert.deepEqual(reaching.sort(), ["Alerts.ts", "Telegram.ts"])
  assert.match(read("Alerts.ts"), /record\.sending\(/)
  assert.deepEqual(
    [...read("Telegram.ts").matchAll(/api\.telegram\.org\/(\w+)/g)].map((m) => m[1]),
    ["file"],
    "the bot only downloads photos from Telegram directly"
  )
  assert.deepEqual(sources.filter((f) => /new Bot\(/.test(read(f))), ["Telegram.ts"])
  assert.match(read("Telegram.ts"), /bot\?\.api\.config\.use\(record\.calls, noLinkPreviews\)/)
  assert.match(
    read("Telegram.ts"),
    /bot\.use\(privateOnly\)\s*\n\s*\/\/[^\n]*\n\s*bot\.use\(async \(ctx, next\) => \{\s*\n\s*await run\(record\.incoming\(ctx\.update\)\)/
  )
})
