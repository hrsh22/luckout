import { NodeHttpServer } from "@effect/platform-node"
import { BitrefillUnavailable, CatalogApi, DrawProof, ProgramInfo, SystemApi } from "@luckout/api"
import { sha256, unhex, verifyCard } from "@luckout/api/draw"
import { Cause, Effect, Layer, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { MODES } from "../../web/lib/modes.ts"
import { HttpRouter } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { Keypair, PublicKey } from "@solana/web3.js"
import { Bitrefill, NO_SUCH_VOUCHER } from "./Bitrefill.ts"
import { CatalogHandlers, readProgram, SystemHandlers } from "./main.ts"
import { base58, lucky, VRF_ORACLE } from "./Program.ts"
import { Purchases } from "./Purchases.ts"
import { Sales } from "./Sales.ts"
import { Chain, checkKeys, SolanaUnavailable } from "./Solana.ts"
import { Telegram } from "./Telegram.ts"
import { fakeBitrefill, solanaLayer, solanaWorld } from "./testing.ts"

// A mainnet server refuses to start half-configured. It dies before building anything, so this
// runs the real entry point with a made-up .env and reads why it stopped.

const secret = () => base58.encode(Keypair.generate().secretKey)
const MAINNET = {
  SOLANA_CLUSTER: "mainnet",
  DATABASE_URL: "postgres://nobody@127.0.0.1:1/none",
  WEB_ORIGIN: "https://luckout.example",
  SOLANA_PROGRAM_ID: Keypair.generate().publicKey.toBase58(),
  SOLANA_OPERATOR_SECRET_KEY: secret(),
  SOLANA_FEE_PAYER_SECRET_KEY: secret(),
  SOLANA_PAY_WALLET_SECRET_KEY: secret(),
  PRIVY_APP_ID: "none",
  BITREFILL_API_KEY: "none",
  BITREFILL_CLIENT_ID: "none",
  BITREFILL_CLIENT_SECRET: "none",
  // Nothing reachable, in case it ever gets past the check.
  SOLANA_RPC_URL: "http://127.0.0.1:1",
  BITREFILL_API_URL: "http://127.0.0.1:1",
  ALERT_TELEGRAM_CHAT_ID: "1",
  ADMIN_ACCOUNTS: "boss"
}
const start = (env: Record<string, string>) => {
  const r = spawnSync(process.execPath, [fileURLToPath(new URL("./main.ts", import.meta.url))], {
    env: { PATH: process.env.PATH ?? "", ...MAINNET, ...env },
    encoding: "utf8",
    timeout: 60_000
  })
  assert.equal(r.status, 1)
  return r.stdout + r.stderr
}
const refusal = (env: Record<string, string>) => /also needs (.*)/.exec(start(env))?.[1]

test("SOLANA_CLUSTER=mainnet needs the bot for alerts, a 32-byte REDEMPTION_KEY and a long SESSION_SECRET", () => {
  assert.equal(
    refusal({ SESSION_SECRET: "short", REDEMPTION_KEY: "ab".repeat(31) }),
    "TELEGRAM_BOT_TOKEN, REDEMPTION_KEY as 64 hex characters, SESSION_SECRET of at least 32 characters"
  )
  assert.equal(
    refusal({ SESSION_SECRET: "x".repeat(32), REDEMPTION_KEY: "AB".repeat(32) }),
    "TELEGRAM_BOT_TOKEN",
    "strong keys pass"
  )
  assert.equal(
    refusal({
      SESSION_SECRET: "x".repeat(32),
      REDEMPTION_KEY: "ab".repeat(32),
      TELEGRAM_BOT_TOKEN: "none",
      SOLANA_RPC_URL: "",
      SOLANA_PAY_WALLET_SECRET_KEY: ""
    }),
    "SOLANA_RPC_URL, SOLANA_PAY_WALLET_SECRET_KEY",
    "a paid RPC and every key of ours"
  )
})

test("the keys are checked against the program before the database is touched", () => {
  // A complete .env, and nothing reachable: it stops at reading the program's Config, not at the database.
  const out = start({ TELEGRAM_BOT_TOKEN: "none", REDEMPTION_KEY: "ab".repeat(32), SESSION_SECRET: "x".repeat(32) })
  assert.match(out, /couldn't read the program's Config/)
})

test("checkKeys refuses an operator, or a Pay Wallet, that isn't the program's", async () => {
  const world = solanaWorld()
  const check = (env: Record<string, string>) =>
    Effect.runPromiseExit(checkKeys.pipe(Effect.provide(solanaLayer({ ...world, env: { ...world.env, ...env } }))))
  assert.equal((await check({}))._tag, "Success", "the world's own keys")
  const operator = Keypair.generate()
  const wrong = await check({ SOLANA_OPERATOR_SECRET_KEY: base58.encode(operator.secretKey) })
  assert.ok(wrong._tag === "Failure")
  assert.match(
    String(Cause.squash(wrong.cause)),
    new RegExp(
      `SOLANA_OPERATOR_SECRET_KEY is ${operator.publicKey.toBase58()}, but the program's operator is ${world.operator.publicKey.toBase58()}`
    )
  )
  const payWallet = await check({ SOLANA_PAY_WALLET_SECRET_KEY: secret() })
  assert.ok(payWallet._tag === "Failure")
  assert.match(
    String(Cause.squash(payWallet.cause)),
    /SOLANA_PAY_WALLET_SECRET_KEY doesn't own the program's Pay Wallet account/
  )
  // The owner's key never goes on the server (ADR-0015), not even as the fee payer.
  const owner = await check({ SOLANA_FEE_PAYER_SECRET_KEY: base58.encode(world.owner.secretKey) })
  assert.ok(owner._tag === "Failure")
  assert.match(String(Cause.squash(owner.cause)), /SOLANA_FEE_PAYER_SECRET_KEY is the program's owner/)
  // Nor does the verifier's (ADR-0018).
  const p = world.program
  world.send(
    [p.instruction(
      "set_verifier",
      { owner: world.owner.publicKey, config: p.config, verifier: p.verifier },
      { verifier: world.feePayer.publicKey }
    )],
    [world.owner]
  )
  const verifier = await check({})
  assert.ok(verifier._tag === "Failure")
  assert.match(String(Cause.squash(verifier.cause)), /SOLANA_FEE_PAYER_SECRET_KEY is the program's verifier/)
})

// The catalog endpoints exactly as main.ts handles them, with Bitrefill faked.
test("a card's page answers 404 for a card Bitrefill doesn't sell, and 503 when its price can't be had", async () => {
  const asked: Array<unknown> = []
  const { handler, dispose } = HttpRouter.toWebHandler(
    HttpApiBuilder.layer(HttpApi.make("luckout").add(CatalogApi)).pipe(
      Layer.provide(CatalogHandlers),
      Layer.provide([
        Layer.succeed(
          Bitrefill,
          fakeBitrefill({
            voucher: (id, options) => {
              asked.push(options)
              return Effect.fail(
                new BitrefillUnavailable({
                  message: id === "made-up" ? NO_SUCH_VOUCHER : "Prices are busy right now; try again in a minute"
                })
              )
            }
          })
        ),
        Layer.succeed(Purchases, { useBy: () => Effect.succeed(undefined) } as unknown as Purchases["Service"]),
        NodeHttpServer.layerHttpServices
      ])
    ),
    { disableLogger: true }
  )
  try {
    const missing = await handler(new Request("http://luckout.test/catalog/made-up"))
    const busy = await handler(new Request("http://luckout.test/catalog/amazon-us"))
    assert.equal(missing.status, 404)
    assert.equal(busy.status, 503)
    assert.match((await busy.json() as { message: string }).message, /busy/)
    assert.deepEqual(asked, [{ page: true }, { page: true }], "the page asks for a price it may keep 10 minutes")
  } finally {
    await dispose()
  }
})

test("the program's public state: its Game Versions are the web app's mode tables, and the Cashback Cap as the program applies it", async () => {
  const world = solanaWorld()
  const p = await Effect.runPromise(readProgram.pipe(Effect.provide(solanaLayer(world))))
  assert.equal(p.cluster, "localnet")
  assert.equal(p.programId, world.program.id.toBase58())
  assert.equal(p.usdcMint, world.mint.toBase58())
  // The shop prices each mode at once from lib/modes.ts; the program decides the real price. They must agree.
  assert.deepEqual(
    p.versions.map((v, n) => ({
      mode: { lucky: n },
      name: v.name,
      premiumBps: v.premiumBps,
      outcomes: [...v.outcomes].sort((a, b) => a.finalBps - b.finalBps)
    })),
    MODES.slice(1).map((m) => ({ ...m, outcomes: [...m.outcomes].sort((a, b) => a.finalBps - b.finalBps) }))
  )
  assert.equal(p.reserve.free, 1_000_000_000, "the world's $1,000 reserve")
  assert.equal(p.reserve.locked, 0)
  const { fixed, reserveBps } = p.reserve.cashbackCap
  assert.equal(p.reserve.maxCashback, Math.min(fixed ?? Infinity, Math.floor(p.reserve.free * reserveBps / 10_000)))
  assert.equal(p.minLuckyCheckout, 500_000, "any Lucky card can be bought")
  assert.deepEqual(p.stats, { luckySettled: 0, luckyAmountTotal: 0, luckyPaidTotal: 0 })
})

test("/program needs no sign-in, and every visitor shares the Config read in the background", async () => {
  const world = solanaWorld()
  let reads = 0
  const chain = Chain.of({
    ...world.chain,
    accounts: (keys) => Effect.suspend(() => (reads++, world.chain.accounts(keys)))
  })
  const { handler, dispose } = HttpRouter.toWebHandler(
    HttpApiBuilder.layer(HttpApi.make("luckout").add(SystemApi)).pipe(
      Layer.provide(SystemHandlers),
      Layer.provide([
        solanaLayer({ ...world, chain }),
        Layer.succeed(SqlClient.SqlClient, {} as SqlClient.SqlClient),
        Layer.succeed(Sales, {} as Sales["Service"]),
        Layer.succeed(Telegram, {} as Telegram["Service"]),
        NodeHttpServer.layerHttpServices
      ])
    ),
    { disableLogger: true }
  )
  try {
    const first = await handler(new Request("http://luckout.test/program"))
    assert.equal(first.status, 200)
    const body = Schema.decodeUnknownSync(ProgramInfo)(await first.json())
    assert.equal(body.versions.length, 3)
    const before = reads
    assert.equal((await handler(new Request("http://luckout.test/program"))).status, 200)
    assert.equal(reads, before, "the second visitor got the cached read")
  } finally {
    await dispose()
  }
})

// A Draw Proof from the real program on LiteSVM: two Classic cards admitted, delivered, settled, answered and finished.
const USDC = 1_000_000n
/** The VRF output MagicBlock's oracle answers with. */
const OUTPUT = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 37 + 11) % 256))

const finishedDraw = () => {
  const world = solanaWorld()
  const p = world.program
  const alice = world.shopper(lucky(1))
  world.give(alice.usdc, 100n * USDC)
  const customer = p.customer(alice.wallet.publicKey)
  world.send(
    [p.instruction("deposit_for", {
      config: p.config,
      customer,
      source: alice.usdc,
      vault: p.vault,
      vault_authority: p.vaultAuthority
    })],
    []
  )
  const checkout = p.checkout(alice.wallet.publicKey, 0n)
  const card = { reference_price: 10n * USDC, mode: lucky(1), max_debit: 12n * USDC, lucky_amount: null }
  world.send(
    [
      p.instruction(
        "admit",
        { operator: world.operator.publicKey, payer: world.feePayer.publicKey, config: p.config, customer, checkout },
        { number: 0n, cards: [card, card] }
      )
    ],
    [world.operator]
  )
  const request = p.randomness(checkout, 0)
  const settle = world.send(
    [
      p.instruction(
        "settle",
        {
          operator: world.operator.publicKey,
          payer: world.feePayer.publicKey,
          config: p.config,
          customer,
          checkout,
          vault: p.vault,
          vault_authority: p.vaultAuthority,
          pay_wallet: world.payWalletUsdc,
          checkout_payer: world.feePayer.publicKey,
          ...p.vrfAccounts(checkout, 0)
        },
        { delivered: Buffer.from([0, 1]), failed: Buffer.alloc(0) }
      )
    ],
    [world.operator]
  )
  const input = Buffer.from(Effect.runSync(world.chain.accounts([request]))[0]!.data.subarray(42, 74))
  const { signature: answer, value } = world.answer(checkout, 0, OUTPUT)
  const finish = world.send(
    [
      p.instruction(
        "finish_draw",
        {
          config: p.config,
          customer,
          checkout,
          randomness: request,
          randomness_payer: world.feePayer.publicKey,
          checkout_payer: world.feePayer.publicKey,
          event_authority: p.eventAuthority,
          program: p.id
        },
        { round: 0 }
      )
    ],
    []
  )
  return { world, checkout, request, input, settle, answer, value, finish, customer: alice.wallet.publicKey }
}

test("/draws/:signature gives a finished Draw's proof, with our request and MagicBlock's answer, and keeps it", async () => {
  const { world, checkout, request, input, settle, answer, value, finish, customer } = finishedDraw()
  // Others touch the Randomness account too: a failed transaction, and another MagicBlock answer, for another input.
  const sig = (n: number) => base58.encode(Buffer.alloc(64, n))
  const [failed, other] = [sig(2), sig(3)]
  const theirs = world.chain.landed(answer).pipe(Effect.runSync)!
  const forInput = (i: Buffer) =>
    theirs.outer!.map((ix) => ({ ...ix, data: Buffer.concat([ix.data.subarray(0, 8), i, ix.data.subarray(40)]) }))
  const fakes = new Map([
    [failed, { ...theirs, error: { text: "failed" } }],
    [other, { ...theirs, outer: forInput(Buffer.alloc(32, 7)) }]
  ])
  let reads = 0
  let down = false
  const chain = Chain.of({
    ...world.chain,
    landed: (s) =>
      Effect.suspend(() => {
        reads++
        if (down) {
          return Effect.fail(
            new SolanaUnavailable({ message: "transaction: https://rpc.example/?api-key=secret timed out" })
          )
        }
        return fakes.has(s) ? Effect.succeed(fakes.get(s)) : world.chain.landed(s)
      }),
    signatures: (key, limit) =>
      Effect.map(
        world.chain.signatures(key, limit),
        (all) => key.equals(request) ? [all[0]!, other, failed, ...all.slice(1)] : all
      )
  })
  const { handler, dispose } = HttpRouter.toWebHandler(
    HttpApiBuilder.layer(HttpApi.make("luckout").add(SystemApi)).pipe(
      Layer.provide(SystemHandlers),
      Layer.provide([
        solanaLayer({ ...world, chain }),
        Layer.succeed(SqlClient.SqlClient, {} as SqlClient.SqlClient),
        Layer.succeed(Sales, {} as Sales["Service"]),
        Layer.succeed(Telegram, {} as Telegram["Service"]),
        NodeHttpServer.layerHttpServices
      ])
    ),
    { disableLogger: true }
  )
  const get = (path: string) => handler(new Request(`http://luckout.test/draws/${path}`))
  try {
    const res = await get(finish)
    assert.equal(res.status, 200)
    const proof = Schema.decodeUnknownSync(DrawProof)(await res.json())
    assert.equal(proof.cluster, "localnet")
    assert.equal(proof.programId, world.program.id.toBase58())
    assert.equal(proof.signature, finish)
    assert.equal(typeof proof.time, "number")
    assert.deepEqual(proof.draws.map((d) => d.card), [0, 1])
    for (const d of proof.draws) {
      assert.equal(d.checkout, checkout.toBase58())
      assert.equal(d.customer, customer.toBase58())
      assert.equal(d.round, 0)
      assert.equal(d.randomness, value.toString("hex"), "the value the callback stored")
      assert.deepEqual(d.request, {
        address: request.toBase58(),
        input: input.toString("hex"),
        requestedBy: settle,
        answer: {
          signature: answer,
          oracle: VRF_ORACLE.toBase58(),
          input: input.toString("hex"),
          output: OUTPUT.toString("hex"),
          proof: { commitmentBase: "00".repeat(32), commitmentHash: "00".repeat(32), scalar: "00".repeat(32) }
        }
      })
      // What the page checks in the browser: MagicBlock's value is sha256 of the output its answer carried.
      assert.equal(await sha256(unhex(d.request.answer!.output)), d.randomness)
      assert.equal(d.version.name, "Classic")
      assert.equal(d.maxPrice - d.cashback, d.finalPrice)
      // What the page recomputes in the browser, from exactly this answer.
      const checks = await verifyCard(
        {
          card: d.card,
          game_version: d.gameVersion,
          reference_price: String(d.referencePrice),
          lucky_amount: String(d.luckyAmount),
          max_price: String(d.maxPrice),
          randomness: d.randomness,
          random: d.random,
          roll: d.roll,
          final_bps: d.finalBps,
          final_price: String(d.finalPrice),
          cashback: String(d.cashback)
        },
        {
          name: d.version.name,
          premium_bps: d.version.premiumBps,
          outcomes: d.version.outcomes.map((o) => ({ final_bps: o.finalBps, chance_bps: o.chanceBps }))
        }
      )
      assert.ok(checks.every((c) => c.ok), JSON.stringify(checks))
    }
    assert.notEqual(proof.draws[0]!.random, proof.draws[1]!.random, "cards drawn together are independent")

    const before = reads
    const one = await get(`${finish}?checkout=${checkout.toBase58()}&card=1`)
    assert.equal(one.status, 200)
    assert.deepEqual(Schema.decodeUnknownSync(DrawProof)(await one.json()).draws.map((d) => d.card), [1])
    assert.equal(reads, before, "a landed proof is read from Solana once")

    assert.equal((await get(`${finish}?card=7`)).status, 404, "no such card in it")
    assert.equal(
      (await get(`${finish}?checkout=${customer.toBase58()}&card=1`)).status,
      404,
      "no Draw of that Checkout in it"
    )
    assert.equal((await get("not-a-signature")).status, 404)
    assert.equal((await get(settle)).status, 404, "a transaction with no Draw")
    assert.equal((await get(sig(9))).status, 404, "one Solana doesn't have")

    down = true
    const outage = await get(sig(8))
    assert.equal(outage.status, 503)
    const body = await outage.text()
    assert.match(body, /Solana isn't answering right now/)
    assert.doesNotMatch(body, /rpc\.example|api-key/, "never the RPC's URL or key")
  } finally {
    await dispose()
  }
})
