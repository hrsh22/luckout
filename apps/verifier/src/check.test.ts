// The verifier's checks (ADR-0018) on recorded answers: staging's first paid invoice (read 2026-12-01, with its token,
// codes, links and emails left out) and its payment from the chain (fixtures/). The payment predates the binding, so the
// tests add the Checkout to it as the server now does. Transactions are built as Purchases.ts builds them.
import { createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token"
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction, type TransactionInstruction } from "@solana/web3.js"
import { encode as encodeToon } from "@toon-format/toon"
import assert from "node:assert/strict"
import { test } from "node:test"
import { encode, IDL_PROGRAM_ID, idl, programAt } from "../../server/src/Program.ts"
import { allowed, base58, check, type Invoice, type Io, Refusal, type RpcTransaction, Unavailable } from "./check.ts"
import { type Env, handle, toolAnswer } from "./index.ts"
import paidInvoice from "./fixtures/invoice-paid.json" with { type: "json" }
import unpaidInvoice from "./fixtures/invoice-unpaid.json" with { type: "json" }
import recordedPayment from "./fixtures/payment.json" with { type: "json" }

const program = programAt(IDL_PROGRAM_ID)
const PROGRAM = program.id.toBase58()
const USDC = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v")
/** Staging's Pay Wallet and its USDC account, which paid the recorded invoice. */
const PAY_WALLET = new PublicKey("9vQpDTkUwS8C4o3jpfS1FjdMoyvpbcyfx4UXgNRYq1RP")
const PAY_USDC = new PublicKey("5wJp3Zb1QVyLuRHMLSPB7EdmRM4iRVxqNAipxpvr6AcX")
const PAID_TO = new PublicKey(paidInvoice.detected_payment_info.address)
const PAYMENT = paidInvoice.detected_payment_info.incoming_tx_ids[0]!

const verifier = Keypair.generate()
const [operator, feePayer, customer] = [Keypair.generate(), Keypair.generate(), Keypair.generate()]
const checkout = program.checkout(customer.publicKey, 0n)
const other = program.checkout(customer.publicKey, 1n)

const accountData = (name: string, value: unknown) => {
  const out: Array<Uint8Array> = [Uint8Array.from(idl.accounts.find((a) => a.name === name)!.discriminator)]
  encode({ defined: { name } }, value, out)
  return Buffer.concat(out)
}
const config = accountData("Config", {
  layout: 2, bump: 255, vault_authority_bump: 255, owner: Keypair.generate().publicKey, pending_owner: null, operator: operator.publicKey,
  usdc_mint: USDC, vault: program.vault, pay_wallet: PAY_USDC, paused: false, cashback_cap: { fixed: 50_000_000n, reserve_bps: 2_000 },
  min_lucky_checkout: 500_000n, free_reserve: 0n, locked_reserve: 0n, proceeds: 0n, repay_daily_cap: 500_000_000n, repay_day: 0n, repaid_today: 0n,
  lucky_settled: 0n, lucky_amount_total: 0n, lucky_paid_total: 0n, guardian: PublicKey.default, advanced: 0n, refunds_pending: 0n,
  verifier_set: true, spare: Buffer.alloc(15), versions: []
})
type Status = "Pending" | "Drawing" | "Delivered" | "Failed" | "Reclaimed"
/** A Checkout of cards at these Reference Prices (micro-USDC), Pending unless said, Lucky where `lucky`. */
const checkoutData = (cards: ReadonlyArray<number | readonly [number, Status]>, o: { advanced?: number; refundPending?: number; lucky?: boolean } = {}) =>
  accountData("Checkout", {
    layout: 1, bump: 254, customer: customer.publicKey, number: 0n, payer: feePayer.publicKey, created_at: 0n, rounds: 0, requested_at: 0n,
    advanced: BigInt(o.advanced ?? 0), refund_pending: BigInt(o.refundPending ?? 0),
    cards: cards.map((c) => {
      const [price, status] = typeof c === "number" ? [c, "Pending" as const] : c
      return {
        mode: o.lucky ? { kind: "Lucky", fields: [1] } : { kind: "Normal" }, reference_price: BigInt(price), lucky_amount: 0n,
        max_price: BigInt(price), locked: 0n, status: { kind: status }, cashback: 0n, round: 0
      }
    })
  })

/** The recorded payment, paying `amount` and naming `names` after the transfer's own four accounts, as the server now does. */
const payment = (o: { names?: ReadonlyArray<PublicKey>; amount?: number; err?: unknown } = {}): RpcTransaction => {
  const tx = structuredClone(recordedPayment) as unknown as { meta: { err: unknown }; transaction: { message: { accountKeys: Array<string>; instructions: Array<{ programIdIndex: number; accounts: Array<number>; data: string }> } } }
  const keys = tx.transaction.message.accountKeys
  const transfer = tx.transaction.message.instructions.find((ix) => keys[ix.programIdIndex] === "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA")!
  for (const n of o.names ?? [checkout]) {
    keys.push(n.toBase58())
    transfer.accounts.push(keys.length - 1)
  }
  if (o.amount !== undefined) {
    const data = Buffer.alloc(10)
    data[0] = 12
    data.writeBigUInt64LE(BigInt(o.amount), 1)
    data[9] = 6
    transfer.data = base58.encode(data)
  }
  if (o.err !== undefined) tx.meta.err = o.err
  return tx as unknown as RpcTransaction
}

const world = (o: { checkout?: Buffer; invoice?: Invoice; payments?: Record<string, RpcTransaction> } = {}) => {
  const asked: Array<string> = []
  const io: Io = {
    account: async (key) => {
      asked.push(`account:${key}`)
      return key === program.config.toBase58() ? { owner: PROGRAM, data: config } : key === checkout.toBase58() ? { owner: PROGRAM, data: o.checkout ?? checkoutData([560_000]) } : undefined
    },
    transaction: async (sig) => (asked.push(`tx:${sig}`), (o.payments ?? { [PAYMENT]: payment() })[sig]),
    invoice: async (id) => (asked.push(`invoice:${id}`), o.invoice ?? (paidInvoice as Invoice))
  }
  return { io, asked }
}

const wire = (ixs: ReadonlyArray<TransactionInstruction>, payer = feePayer.publicKey) => {
  const tx = new Transaction({ feePayer: payer, blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 0 }).add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 10_000 }),
    ...ixs
  )
  return tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64")
}
const settleIx = (delivered: ReadonlyArray<number>, failed: ReadonlyArray<number> = [], signer = verifier.publicKey) =>
  program.instruction("settle", {
    operator: operator.publicKey, payer: feePayer.publicKey, config: program.config, customer: program.customer(customer.publicKey), checkout,
    vault: program.vault, vault_authority: program.vaultAuthority, pay_wallet: PAY_USDC, checkout_payer: feePayer.publicKey,
    verifier: program.verifier, verifier_signer: signer
  }, { delivered: Buffer.from(delivered), failed: Buffer.from(failed) })
const payRefundIx = (at = checkout) =>
  program.instruction("pay_refund", {
    payer: PAY_WALLET, config: program.config, customer: program.customer(customer.publicKey), checkout: at, from: PAY_USDC, vault: program.vault, checkout_payer: feePayer.publicKey
  }, { amount: 1n })

const ask = (transaction: string, w = world(), invoice = paidInvoice.invoice_id) => check({ transaction, invoice: { id: invoice, token: "secret-token" } }, PROGRAM, verifier.publicKey.toBase58(), w.io)
const refused = async (transaction: string, w: ReturnType<typeof world>, why: RegExp) => {
  const e = await ask(transaction, w).then(() => undefined, (e: unknown) => e)
  assert.ok(e instanceof Refusal, `expected a refusal (${why}), got ${e}`)
  assert.match(e.message, why)
}

// ---------- settle ----------

test("a settle confirming a card the invoice delivered, paid by our Pay Wallet naming its Checkout, is signed", async () => {
  const w = world()
  const ok = await ask(wire([settleIx([0])]), w)
  assert.equal(ok.kind, "settle")
  assert.equal(ok.checkout, checkout.toBase58())
  assert.deepEqual(w.asked.sort(), [`account:${checkout.toBase58()}`, `account:${program.config.toBase58()}`, `invoice:${paidInvoice.invoice_id}`, `tx:${PAYMENT}`].sort())
  // With the Pay Wallet's refund of the same Checkout in it (ADR-0016), and with an advance it takes.
  await ask(wire([settleIx([0]), payRefundIx()]))
  await ask(wire([settleIx([0])]), world({ checkout: checkoutData([560_000], { advanced: 60_000 }) }))
})

test("a payment that names no Checkout, or another, stands behind none: an invoice paid for one can't settle another", async () => {
  await refused(wire([settleIx([0])]), world({ payments: { [PAYMENT]: payment({ names: [] }) } }), /doesn't name this Checkout/)
  await refused(wire([settleIx([0])]), world({ payments: { [PAYMENT]: payment({ names: [other] }) } }), /doesn't name this Checkout/)
  await refused(wire([settleIx([0])]), world({ payments: { [PAYMENT]: payment({ names: [checkout, other] }) } }), /doesn't name this Checkout/)
  // A payment that failed onchain paid nothing.
  await refused(wire([settleIx([0])]), world({ payments: { [PAYMENT]: payment({ err: { InstructionError: [4, { Custom: 1 }] } }) } }), /no payment of invoice .* names this Checkout/)
  const unpaid = { ...paidInvoice, detected_payment_info: null } as unknown as Invoice
  await refused(wire([settleIx([0])]), world({ invoice: unpaid }), /isn't paid/)
})

test("the Vault never sends the Pay Wallet more for a Checkout than the Pay Wallet paid for it, past 2% (at least 5 cents)", async () => {
  // Today Reference Prices and the invoice are equal; a price that fell before the order makes the invoice a little cheaper.
  assert.equal(allowed(560_000n), 610_000n, "5 cents on a small card")
  assert.equal(allowed(100_000_000n), 102_000_000n, "2% on a big one")
  await ask(wire([settleIx([0])]), world({ checkout: checkoutData([610_000]) }))
  await refused(wire([settleIx([0])]), world({ checkout: checkoutData([610_001]) }), /\$0\.61 for this Checkout, more than the \$0\.56 it paid/)
  const big = { [PAYMENT]: payment({ amount: 100_000_000 }) }
  await ask(wire([settleIx([0])]), world({ checkout: checkoutData([102_000_000]), payments: big }))
  await refused(wire([settleIx([0])]), world({ checkout: checkoutData([102_000_001]), payments: big }), /more than the \$100\.00/)
  // Cards confirmed before count, and so does an advance (or a pending refund) the confirmed cards don't take.
  await refused(wire([settleIx([1])]), world({ checkout: checkoutData([[560_000, "Delivered"], 560_000]), payments: big }), /has 1 card\(s\) delivered/)
  const two = { ...paidInvoice, orders: [...paidInvoice.orders, { ...paidInvoice.orders[0]!, order_id: "order-2" }] } as Invoice
  await ask(wire([settleIx([1])]), world({ checkout: checkoutData([[300_000, "Delivered"], 300_000]), invoice: two }))
  await refused(wire([settleIx([0])]), world({ checkout: checkoutData([100_000, 600_000], { advanced: 700_000 }) }), /\$0\.70 for this Checkout/)
  await refused(wire([settleIx([0])]), world({ checkout: checkoutData([300_000, 300_000], { refundPending: 400_000 }) }), /\$0\.70 for this Checkout/)
})

test("never more cards confirmed than Bitrefill delivered", async () => {
  const half = { ...paidInvoice, orders: [paidInvoice.orders[0]!, { ...paidInvoice.orders[0]!, order_id: "order-2", status: "failed" }] } as Invoice
  const two = checkoutData([280_000, 280_000])
  await ask(wire([settleIx([0], [1])]), world({ checkout: two, invoice: half }))
  await refused(wire([settleIx([0, 1])]), world({ checkout: two, invoice: half }), /has 1 card\(s\) delivered, and the Checkout would have 2/)
  const refunded = { ...paidInvoice, orders: [{ ...paidInvoice.orders[0]!, refunded: true }] } as Invoice
  await refused(wire([settleIx([0])]), world({ invoice: refunded }), /has 0 card\(s\) delivered/)
})

test("only a settle that confirms a card, and exactly that, is signed", async () => {
  const w = world({ checkout: checkoutData([280_000, 280_000]) })
  await refused(wire([settleIx([], [0])]), w, /confirms no card, so it needs no verifier/)
  await refused(wire([settleIx([0]), SystemProgram.transfer({ fromPubkey: feePayer.publicKey, toPubkey: operator.publicKey, lamports: 1 })]), w, /does more than settle/)
  await refused(wire([settleIx([0]), settleIx([1])]), w, /names the verifier somewhere besides/)
  await refused(wire([settleIx([0]), payRefundIx(other)]), w, /does more than settle/)
  await refused(wire([SystemProgram.transfer({ fromPubkey: feePayer.publicKey, toPubkey: operator.publicKey, lamports: 1 }), settleIx([0])]), w, /does something before/)
  await refused(wire([ComputeBudgetProgram.requestHeapFrame({ bytes: 64 * 1024 }), settleIx([0])]), w, /does something before/)
  await refused(wire([program.instruction("set_paused", { owner: verifier.publicKey, config: program.config }, { paused: true })]), w, /neither a settle nor an advance/)
})

test("the verifier's signature carries only into the program's check of it, and never pays", async () => {
  const w = world()
  // Not the fee payer, not writable, and named nowhere else.
  await refused(wire([settleIx([0])], verifier.publicKey), w, /read-only signer, or makes it pay/)
  const writable = settleIx([0])
  writable.keys.at(-1)!.isWritable = true
  await refused(wire([writable]), w, /read-only signer, or makes it pay/)
  await refused(wire([settleIx([0]), program.instruction("pay_refund", {
    payer: verifier.publicKey, config: program.config, customer: program.customer(customer.publicKey), checkout, from: PAY_USDC, vault: program.vault, checkout_payer: feePayer.publicKey
  }, { amount: 1n })]), w, /somewhere besides the program's check/)
  await refused(wire([settleIx([0], [], operator.publicKey)]), w, /read-only signer/)
  // A versioned transaction, or one cut short, isn't read at all.
  const legacy = Buffer.from(wire([settleIx([0])]), "base64")
  const v0 = Buffer.concat([legacy.subarray(0, 1 + 64 * legacy[0]!), Uint8Array.of(0x80), legacy.subarray(1 + 64 * legacy[0]!)])
  await assert.rejects(ask(v0.toString("base64"), w), /isn't a legacy transaction/)
  await assert.rejects(ask(legacy.subarray(0, legacy.length - 3).toString("base64"), w), /cut short/)
})

// ---------- advance + payment ----------

const UNPAID_TO = new PublicKey(unpaidInvoice.payment_info.address)
const advanceTx = (o: { amount?: number; pays?: number; to?: PublicKey; ataOf?: PublicKey; names?: ReadonlyArray<PublicKey>; mint?: PublicKey; extra?: ReadonlyArray<TransactionInstruction> } = {}) => {
  const to = o.to ?? UNPAID_TO
  const ata = getAssociatedTokenAddressSync(USDC, o.ataOf ?? to, true)
  const transfer = createTransferCheckedInstruction(PAY_USDC, o.mint ?? USDC, ata, PAY_WALLET, BigInt(o.pays ?? 560_000), 6)
  for (const n of o.names ?? [checkout]) transfer.keys.push({ pubkey: n, isSigner: false, isWritable: false })
  return wire([
    program.instruction("advance", {
      operator: operator.publicKey, config: program.config, checkout, vault: program.vault, vault_authority: program.vaultAuthority, pay_wallet: PAY_USDC,
      verifier: program.verifier, verifier_signer: verifier.publicKey
    }, { amount: BigInt(o.amount ?? 60_000) }),
    createAssociatedTokenAccountIdempotentInstruction(feePayer.publicKey, getAssociatedTokenAddressSync(USDC, to, true), to, USDC),
    transfer,
    ...(o.extra ?? [])
  ])
}
const unpaid = () => world({ invoice: unpaidInvoice as Invoice })

test("an advance whose payment pays the unpaid invoice exactly, in USDC from the Pay Wallet, naming the Checkout it advances, is signed", async () => {
  const ok = await ask(advanceTx(), unpaid())
  assert.equal(ok.kind, "advance")
  await ask(advanceTx({ amount: 560_000 }), unpaid())
})

test("an advance is refused unless its payment is exactly the invoice's, to its address, and names its Checkout", async () => {
  const w = unpaid()
  await refused(advanceTx({ pays: 560_001 }), w, /\$0\.56 isn't what invoice/)
  await refused(advanceTx({ pays: 500_000 }), w, /isn't what invoice/)
  await refused(advanceTx({ to: Keypair.generate().publicKey }), w, /doesn't go to invoice/)
  await refused(advanceTx({ ataOf: Keypair.generate().publicKey }), w, /doesn't go to invoice/)
  await refused(advanceTx({ names: [] }), w, /doesn't name the Checkout it advances/)
  await refused(advanceTx({ names: [other] }), w, /doesn't name the Checkout it advances/)
  await refused(advanceTx({ amount: 560_001 }), w, /more than the payment/)
  await refused(advanceTx({ mint: Keypair.generate().publicKey }), w, /isn't USDC from the Pay Wallet/)
  await refused(advanceTx({ extra: [SystemProgram.transfer({ fromPubkey: feePayer.publicKey, toPubkey: operator.publicKey, lamports: 1 })] }), w, /isn't an advance with one payment/)
  await refused(advanceTx(), world({ invoice: paidInvoice as Invoice }), /isn't waiting for its payment/)
  await refused(advanceTx(), world({ invoice: { ...unpaidInvoice, payment_info: { ...unpaidInvoice.payment_info, contractAddress: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB" } } as Invoice }), /doesn't want USDC/)
})

// ---------- the Worker ----------

const env: Env = {
  PROGRAM_ID: PROGRAM,
  VERIFIER_SECRET_KEY: base58.encode(verifier.secretKey),
  VERIFIER_TOKEN: "s3cret",
  SOLANA_RPC_URL: "https://rpc.invalid",
  BITREFILL_CLIENT_ID: "client",
  BITREFILL_CLIENT_SECRET: "secret",
  TELEGRAM_BOT_TOKEN: "bot",
  ALERT_TELEGRAM_CHAT_ID: "-100"
}
const call = async (body: unknown, io: Io, token = "s3cret") => {
  const waits: Array<Promise<unknown>> = []
  const res = await handle(new Request("https://verifier.test/cosign", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) }), env, { waitUntil: (p) => void waits.push(p) }, io)
  await Promise.all(waits)
  return { status: res.status, body: await res.json() as Record<string, string> }
}

test("the Worker answers our server's token only, signs what passes with the verifier's key, and tells the admins itself about every refusal", async () => {
  const told: Array<string> = []
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    told.push(`${url} ${init.body}`)
    return new Response("{}")
  }) as typeof fetch
  try {
    const w = world()
    const transaction = wire([settleIx([0])])
    const body = { transaction, invoice: { id: paidInvoice.invoice_id, token: "secret-token" } }
    assert.equal((await call(body, w.io, "wrong")).status, 401)
    assert.deepEqual(w.asked, [], "a stranger reads nothing")
    assert.equal((await call({ transaction }, w.io)).status, 400)

    const ok = await call(body, w.io)
    assert.equal(ok.status, 200)
    const message = (await check({ transaction, invoice: body.invoice }, PROGRAM, verifier.publicKey.toBase58(), world().io)).message
    const key = await crypto.subtle.importKey("raw", Uint8Array.from(verifier.publicKey.toBytes()), { name: "Ed25519" }, false, ["verify"])
    assert.ok(await crypto.subtle.verify({ name: "Ed25519" }, key, base58.decode(ok.body.signature!), message), "the verifier's signature of the message")
    assert.deepEqual(told, [])

    const no = await call({ ...body, transaction: wire([settleIx([0])]) }, world({ payments: { [PAYMENT]: payment({ names: [other] }) } }).io)
    assert.deepEqual([no.status, no.body.refused], [422, `our payment ${PAYMENT} of invoice ${paidInvoice.invoice_id} doesn't name this Checkout`])
    assert.equal(told.length, 1)
    assert.match(told[0]!, /^https:\/\/api\.telegram\.org\/botbot\/sendMessage /)
    assert.match(told[0]!, new RegExp(`refused to sign a settle for Checkout ${checkout.toBase58()} \\(invoice ${paidInvoice.invoice_id}\\)`))

    const down = await call(body, { ...w.io, invoice: () => Promise.reject(new Unavailable("Bitrefill answered HTTP 502")) })
    assert.deepEqual([down.status, down.body.error], [503, "Bitrefill answered HTTP 502"])
    assert.equal(told.length, 1, "Bitrefill or the RPC being down isn't a refusal")
  } finally {
    globalThis.fetch = realFetch
  }
})

test("Bitrefill's answer reads as TOON or JSON, over SSE; a tool error is Bitrefill's trouble, not a verdict", () => {
  const sse = (text: string, isError = false) => `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }], isError } })}\n\n`
  assert.deepEqual(toolAnswer(sse(encodeToon(paidInvoice))), paidInvoice)
  assert.deepEqual(toolAnswer(JSON.stringify({ result: { content: [{ text: JSON.stringify(unpaidInvoice) }] } })), unpaidInvoice)
  assert.ok(toolAnswer(sse("error: Invoice not found", true)) instanceof Unavailable)
  assert.ok(toolAnswer("<html>Bad gateway</html>") instanceof Unavailable)
})
