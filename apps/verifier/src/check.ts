/**
 * What the verifier signs (ADR-0018), and why. It is handed one transaction the server prepared, and signs it only if it
 * is exactly a `settle` that confirms cards, or an `advance` with its payment, for our program, and what it reads for
 * itself (the Checkout and the payment from the chain, the invoice from Bitrefill) shows the money leaving the Vault for
 * the Pay Wallet paid for those cards. Everything here is pure but for `Io`, so the rules are tested on recorded answers.
 */
import idl from "../../../programs/idl/luckout.json" with { type: "json" }

/** It looked and won't sign: the reason goes back to the server and to the admins. */
export class Refusal extends Error {}
/** Bitrefill or the RPC didn't answer: the server tries again. */
export class Unavailable extends Error {}
const refuse = (reason: string): never => {
  throw new Refusal(reason)
}

export const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111"
export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
export const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"

/**
 * How far the delivered cards' Reference Prices may run past what the Pay Wallet paid: 2%, and at least 5 cents. Today
 * they're equal; a card's price that falls between its admission and its order (up to an hour, for a checkout that waited
 * for the float) makes the invoice cheaper, and the server never pays one that costs more.
 */
export const SLACK_BPS = 200n
export const SLACK_MIN = 50_000n
export const allowed = (paid: bigint) =>
  paid + (paid * SLACK_BPS / 10_000n > SLACK_MIN ? paid * SLACK_BPS / 10_000n : SLACK_MIN)

// ---------- base58 ----------

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
export const base58 = {
  encode: (bytes: Uint8Array) => {
    let n = bytes.reduce((acc, b) => acc * 256n + BigInt(b), 0n)
    let out = ""
    while (n > 0n) {
      out = B58[Number(n % 58n)] + out
      n /= 58n
    }
    for (const b of bytes) {
      if (b !== 0) break
      out = "1" + out
    }
    return out
  },
  decode: (text: string) => {
    let n = 0n
    for (const ch of text) {
      const i = B58.indexOf(ch)
      if (i < 0) throw new Error("not base58")
      n = n * 58n + BigInt(i)
    }
    const out: Array<number> = []
    for (; n > 0n; n /= 256n) out.unshift(Number(n % 256n))
    return Uint8Array.from([...Array.from({ length: /^1*/.exec(text)![0].length }, () => 0), ...out])
  }
}

// ---------- the transaction ----------

export interface Ix {
  readonly program: string
  readonly accounts: ReadonlyArray<string>
  readonly data: Uint8Array
}
export interface Decoded {
  /** The bytes every signature signs. */
  readonly message: Uint8Array<ArrayBuffer>
  readonly keys: ReadonlyArray<string>
  readonly required: number
  readonly readonlySigned: number
  readonly instructions: ReadonlyArray<Ix>
}

/** A legacy transaction, as the server builds every one. */
export const decodeTransaction = (bytes: Uint8Array): Decoded => {
  let at = 0
  const byte = (b: Uint8Array) => {
    if (at >= b.length) refuse("the transaction is cut short")
    return b[at++]!
  }
  const shortVec = (b: Uint8Array) => {
    let n = 0
    for (let shift = 0;; shift += 7) {
      const x = byte(b)
      n |= (x & 0x7f) << shift
      if (!(x & 0x80)) return n
    }
  }
  const take = (b: Uint8Array, n: number) => {
    if (at + n > b.length) refuse("the transaction is cut short")
    return b.subarray(at, at += n)
  }
  take(bytes, 64 * shortVec(bytes))
  const message = Uint8Array.from(bytes.subarray(at))
  at = 0
  const [required, readonlySigned] = [byte(message), byte(message)]
  if (required & 0x80) refuse("it isn't a legacy transaction")
  byte(message)
  const keys = Array.from({ length: shortVec(message) }, () => base58.encode(take(message, 32)))
  take(message, 32)
  const key = (i: number) => keys[i] ?? refuse("an instruction names an account the transaction doesn't have")
  const instructions = Array.from({ length: shortVec(message) }, () => {
    const program = key(byte(message))
    const accounts = Array.from(take(message, shortVec(message)), key)
    return { program, accounts, data: take(message, shortVec(message)) }
  })
  if (at !== message.length) refuse("the transaction has bytes past its instructions")
  return { message, keys, required, readonlySigned, instructions }
}

// ---------- the program's accounts and instructions, from its IDL ----------

const same = (a: ArrayLike<number>, b: ArrayLike<number>) =>
  a.length >= b.length && Array.from(b).every((x, i) => a[i] === x)
const instruction = (name: string) => idl.instructions.find((i) => i.name === name)!
const slot = (ix: string, account: string) => instruction(ix).accounts.findIndex((a) => a.name === account)
const discriminator = (name: string) => idl.accounts.find((a) => a.name === name)!.discriminator

class Reader {
  at = 0
  readonly b: Uint8Array
  constructor(b: Uint8Array) {
    this.b = b
  }
  take(n: number) {
    if (this.at + n > this.b.length) refuse("an account is shorter than its layout")
    return this.b.subarray(this.at, this.at += n)
  }
  u8 = () => this.take(1)[0]!
  u32 = () => {
    const b = this.take(4)
    return new DataView(b.buffer, b.byteOffset, 4).getUint32(0, true)
  }
  u64 = () => {
    const b = this.take(8)
    return new DataView(b.buffer, b.byteOffset, 8).getBigUint64(0, true)
  }
  key = () => base58.encode(this.take(32))
}

/** The bits of Config the checks need: the mint, the Pay Wallet's USDC account, and the verified advances so far. */
export const readConfig = (data: Uint8Array) => {
  if (!same(data, discriminator("Config"))) refuse("that isn't the program's Config")
  const r = new Reader(data.subarray(8))
  r.take(3)
  r.key()
  if (r.u8()) r.key()
  r.key()
  const [usdcMint, vault, payWallet] = [r.key(), r.key(), r.key()]
  r.u8()
  if (r.u8()) r.u64()
  r.u32()
  // From the smallest Lucky Checkout to the Live Average's counters; then the guardian, the advance and refund totals,
  // and whether a verifier is set.
  for (let i = 0; i < 10; i++) r.u64()
  r.key()
  r.take(17)
  return { usdcMint, vault, payWallet, verifiedAdvances: r.u64() }
}

export type CardStatus = "Pending" | "Drawing" | "Delivered" | "Failed" | "Reclaimed"
const STATUSES: ReadonlyArray<CardStatus> = ["Pending", "Drawing", "Delivered", "Failed", "Reclaimed"]

export const readCheckout = (data: Uint8Array) => {
  if (!same(data, discriminator("Checkout"))) refuse("that isn't a Checkout")
  const r = new Reader(data.subarray(8))
  r.take(2)
  r.key()
  r.u64()
  r.key()
  r.u64()
  r.u8()
  r.u64()
  const [advanced, refundPending] = [r.u64(), r.u64()]
  const cards = Array.from({ length: r.u32() }, () => {
    if (r.u8() === 1) r.u32()
    const referencePrice = r.u64()
    r.take(24)
    const status = STATUSES[r.u8()] ?? refuse("a card has a status this build doesn't know")
    r.take(9)
    return { referencePrice, status }
  })
  return { advanced, refundPending, cards }
}

// ---------- what a signature is for (state.rs `settle_binding`, `advance_binding`) ----------

const u64le = (n: bigint) => {
  const b = new Uint8Array(8)
  new DataView(b.buffer).setBigUint64(0, n, true)
  return b
}
const sha256 = async (...parts: ReadonlyArray<Uint8Array>) =>
  base58.encode(new Uint8Array(await crypto.subtle.digest("SHA-256", Uint8Array.from(parts.flatMap((p) => [...p])))))
const text = (s: string) => new TextEncoder().encode(s)

/** The Checkout as checked: a settle lands only on it, so one check can't be spent twice. */
export const settleBinding = (checkout: string, co: ReturnType<typeof readCheckout>) =>
  sha256(
    text("luckout-settle"),
    base58.decode(checkout),
    Uint8Array.of(co.cards.filter((c) => c.status === "Delivered" || c.status === "Drawing").length),
    u64le(co.advanced),
    u64le(co.refundPending)
  )
/** The next verified advance: of advances signed together, only one lands. */
export const advanceBinding = (verifiedAdvances: bigint) => sha256(text("luckout-advance"), u64le(verifiedAdvances))

/** "0.56" → 560_000; undefined if it isn't an amount. */
export const usdc = (amount: string | undefined) => {
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(amount ?? "")
  return m ? BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0")) : undefined
}

// ---------- what the checks read ----------

/** A Bitrefill invoice, as get-invoice-by-id reads it back (only what the checks use). */
export interface Invoice {
  readonly invoice_status?: string
  /** An unpaid invoice: pay exactly `altBasePrice` base units of the mint `contractAddress` to `address`. */
  readonly payment_info?: {
    readonly address?: string
    readonly contractAddress?: string
    readonly altBasePrice?: number
  } | null
  /** A paid one: where it was paid, what it cost (USDC, "0.56"), and the transactions that paid it. */
  readonly detected_payment_info?: {
    readonly address?: string
    readonly price?: string
    readonly incoming_tx_ids?: ReadonlyArray<string>
  } | null
  readonly orders?: ReadonlyArray<
    {
      readonly status?: string
      readonly refunded?: boolean
      readonly product?: { readonly id?: string; readonly value?: unknown }
    }
  >
}

/** A landed transaction as the RPC's getTransaction answers in "json". */
export interface RpcTransaction {
  readonly meta: {
    readonly err: unknown
    readonly postTokenBalances?: ReadonlyArray<
      { readonly accountIndex: number; readonly mint: string; readonly owner?: string }
    >
    readonly loadedAddresses?: { readonly writable: ReadonlyArray<string>; readonly readonly: ReadonlyArray<string> }
  } | null
  readonly transaction: {
    readonly message: {
      readonly accountKeys: ReadonlyArray<string>
      readonly instructions: ReadonlyArray<
        { readonly programIdIndex: number; readonly accounts: ReadonlyArray<number>; readonly data: string }
      >
    }
  }
}

export interface Io {
  account(key: string): Promise<{ readonly owner: string; readonly data: Uint8Array } | undefined>
  transaction(signature: string): Promise<RpcTransaction | undefined>
  invoice(id: string, token: string): Promise<Invoice>
  /** What Bitrefill asks for `product`'s `value` card now (micro-USD); undefined if it doesn't sell it. */
  price(product: string, value: string): Promise<bigint | undefined>
}

/** One USDC transfer (TransferChecked) in an instruction: from, to, how much, and what it names after its own four accounts. */
const transferOf = (ix: Ix) => {
  if (ix.program !== TOKEN_PROGRAM || ix.data[0] !== 12 || ix.data.length !== 10) return undefined
  const amount = new DataView(ix.data.buffer, ix.data.byteOffset).getBigUint64(1, true)
  const [source, mint, destination] = ix.accounts
  return { source, mint, destination, amount, decimals: ix.data[9], names: ix.accounts.slice(4) }
}

// ---------- the checks ----------

export interface Request {
  readonly transaction: string
  readonly invoice: { readonly id: string; readonly token: string }
}
export interface Checked {
  readonly message: Uint8Array<ArrayBuffer>
  readonly kind: "settle" | "advance"
  readonly checkout: string
}

/** What a refusal was about, for the admins' alert. */
export class Refused extends Refusal {
  readonly kind: string
  readonly checkout: string | undefined
  constructor(kind: string, checkout: string | undefined, reason: string) {
    super(reason)
    this.kind = kind
    this.checkout = checkout
  }
}

/**
 * Checks `req` for the verifier `me` of `program`; returns the message to sign, or throws Refusal (or Refused, with what
 * it was about) or Unavailable.
 */
export const check = async (req: Request, program: string, me: string, io: Io): Promise<Checked> => {
  const tx = decodeTransaction(Uint8Array.from(atob(req.transaction), (c) => c.charCodeAt(0)))
  const ours = tx.instructions.filter((ix) => ix.program === program)
  const main = ours[0]
  const kind = main && same(main.data, instruction("settle").discriminator)
    ? "settle"
    : main && same(main.data, instruction("advance").discriminator)
    ? "advance"
    : undefined
  if (!main || !kind) return refuse("it is neither a settle nor an advance")
  const checkout = main.accounts[slot(kind, "checkout")] ?? refuse("it names no Checkout")
  try {
    // Our signature carries only into the program's own check of it: nowhere else, and it pays for nothing.
    const at = tx.keys.indexOf(me)
    if (at <= 0 || at >= tx.required || at < tx.required - tx.readonlySigned) {
      refuse("it doesn't ask for the verifier as a read-only signer, or makes it pay")
    }
    const uses = tx.instructions.flatMap((ix) => [ix.program, ...ix.accounts]).filter((k) => k === me).length
    if (uses !== 1 || main.accounts[slot(kind, "verifier_signer")] !== me) {
      refuse("it names the verifier somewhere besides the program's check")
    }
    const rest = tx.instructions.filter((ix) => ix.program !== COMPUTE_BUDGET || (ix.data[0] !== 2 && ix.data[0] !== 3))
    if (rest[0] !== main) refuse("it does something before the program's instruction")

    const [configAccount, checkoutAccount] = await Promise.all([
      io.account(main.accounts[slot(kind, "config")]!),
      io.account(checkout)
    ])
    if (configAccount?.owner !== program) refuse("its Config isn't the program's")
    if (checkoutAccount?.owner !== program) refuse("its Checkout isn't open")
    const config = readConfig(configAccount!.data)
    const co = readCheckout(checkoutAccount!.data)
    // The transaction names the state these checks run on, and the program lands it on nothing else (ADR-0018). Read a
    // moment apart, the two can differ: then it is built again, never signed.
    const binding = kind === "settle"
      ? await settleBinding(checkout, co)
      : await advanceBinding(config.verifiedAdvances)
    if (main.accounts[slot(kind, "verifier_binding")] !== binding) {
      throw new Unavailable(
        "it names another state of the Checkout than the one read now, or another advance went first: build it again"
      )
    }
    const invoice = await io.invoice(req.invoice.id, req.invoice.token)
    if (kind === "settle") await settle(main, rest.slice(1), checkout, config, co, invoice, req.invoice.id, io, program)
    else await advance(main, rest.slice(1), checkout, config, invoice, req.invoice.id, io)
    return { message: tx.message, kind, checkout }
  } catch (e) {
    throw e instanceof Refusal && !(e instanceof Refused) ? new Refused(kind, checkout, e.message) : e
  }
}

const settle = async (
  ix: Ix,
  after: ReadonlyArray<Ix>,
  checkout: string,
  config: ReturnType<typeof readConfig>,
  co: ReturnType<typeof readCheckout>,
  invoice: Invoice,
  invoiceId: string,
  io: Io,
  program: string
) => {
  // Then at most the Pay Wallet paying a pending refund of this same Checkout into the Vault (ADR-0016).
  const refund = after[0]
  if (
    after.length > 1 ||
    (refund &&
      (refund.program !== program || !same(refund.data, instruction("pay_refund").discriminator) ||
        refund.accounts[slot("pay_refund", "checkout")] !== checkout))
  ) {
    refuse("it does more than settle")
  }
  const r = new Reader(ix.data.subarray(8))
  const delivered = Array.from(r.take(r.u32()))
  r.take(r.u32())
  if (delivered.length === 0) refuse("it confirms no card, so it needs no verifier")
  const confirmed = delivered.map((i) =>
    co.cards[i]?.status === "Pending" ? co.cards[i]!.referencePrice : refuse(`card ${i} isn't Pending`)
  )
  const before = co.cards.filter((c) => c.status === "Delivered" || c.status === "Drawing")

  // Bitrefill delivered at least as many cards as the Checkout will have delivered.
  const shipped = (invoice.orders ?? []).filter((o) => o.status === "delivered" && !o.refunded).length
  if (shipped < before.length + delivered.length) {
    refuse(
      `invoice ${invoiceId} has ${shipped} card(s) delivered, and the Checkout would have ${
        before.length + delivered.length
      }`
    )
  }

  // What our Pay Wallet paid the invoice's address, by transfers naming this Checkout. One naming another, or none, means
  // the invoice was paid for something else, so it can't stand behind this one.
  const paidTo = invoice.detected_payment_info?.address ?? refuse(`invoice ${invoiceId} isn't paid`)
  let paid = 0n
  for (const signature of invoice.detected_payment_info?.incoming_tx_ids ?? []) {
    const landed = await io.transaction(signature)
    if (!landed) throw new Unavailable(`the RPC doesn't have ${signature} yet`)
    if (landed.meta?.err !== null) continue
    const keys = [
      ...landed.transaction.message.accountKeys,
      ...(landed.meta.loadedAddresses?.writable ?? []),
      ...(landed.meta.loadedAddresses?.readonly ?? [])
    ]
    const owner = (k: string | undefined) => landed.meta!.postTokenBalances?.find((b) => keys[b.accountIndex] === k)
    for (const raw of landed.transaction.message.instructions) {
      const t = transferOf({
        program: keys[raw.programIdIndex]!,
        accounts: raw.accounts.map((i) => keys[i]!),
        data: base58.decode(raw.data)
      })
      if (!t || t.source !== config.payWallet || t.mint !== config.usdcMint) continue
      const to = owner(t.destination)
      if (to?.owner !== paidTo || to.mint !== config.usdcMint) continue
      if (t.names.length !== 1 || t.names[0] !== checkout) {
        refuse(`our payment ${signature} of invoice ${invoiceId} doesn't name this Checkout`)
      }
      paid += t.amount
    }
  }
  if (paid === 0n) refuse(`no payment of invoice ${invoiceId} from the Pay Wallet names this Checkout`)
  // Never more than the invoice cost: paying it twice over buys nothing more.
  const price = usdc(invoice.detected_payment_info?.price) ?? refuse(`invoice ${invoiceId} doesn't say what it cost`)
  let bound = paid < price ? paid : price
  // An order Bitrefill didn't deliver goes back to the payer, so then only what the delivered cards cost stands behind
  // the confirmed ones, whichever cards they are.
  const orders = invoice.orders ?? []
  const kept = orders.filter((o) => o.status === "delivered" && !o.refunded)
  if (kept.length < orders.length) {
    let worth = 0n
    for (const o of kept) {
      const [id, value] = [String(o.product?.id ?? ""), String(o.product?.value ?? "")]
      worth += (await io.price(id, value)) ??
        refuse(`Bitrefill doesn't sell ${id} ${value} now, so invoice ${invoiceId}'s delivered cards can't be priced`)
    }
    if (worth < bound) bound = worth
  }

  // The Vault never sends the Pay Wallet more for this Checkout than that: its delivered cards' prices, and any advance
  // (or pending refund) they don't take.
  const now = confirmed.reduce((s, p) => s + p, 0n)
  const taken = now < co.advanced ? now : co.advanced
  const owed = before.reduce((s, c) => s + c.referencePrice, 0n) + now + co.advanced + co.refundPending - taken
  if (owed > allowed(bound)) {
    refuse(
      `the Vault would send the Pay Wallet ${usd(owed)} for this Checkout, more than the ${usd(bound)} ${
        kept.length < orders.length ? "the cards Bitrefill delivered cost on" : "it paid"
      } invoice ${invoiceId}`
    )
  }
}

const advance = async (
  ix: Ix,
  after: ReadonlyArray<Ix>,
  checkout: string,
  config: ReturnType<typeof readConfig>,
  invoice: Invoice,
  invoiceId: string,
  io: Io
) => {
  const amount = new Reader(ix.data.subarray(8)).u64()
  const pay = invoice.payment_info
  if (invoice.invoice_status !== "unpaid" || !pay?.address) refuse(`invoice ${invoiceId} isn't waiting for its payment`)
  if (pay!.contractAddress !== config.usdcMint) refuse(`invoice ${invoiceId} doesn't want USDC`)
  // Opening the invoice address's USDC account (the ATA program checks it is that address's), then the payment into it.
  const [open, transfer] = after
  const t = transfer && transferOf(transfer)
  if (
    after.length !== 2 || !open || open.program !== ATA_PROGRAM || open.data.length !== 1 || open.data[0] !== 1 || !t
  ) refuse("it isn't an advance with one payment")
  if (
    open!.accounts[2] !== pay!.address || open!.accounts[3] !== config.usdcMint || t!.destination !== open!.accounts[1]
  ) refuse(`its payment doesn't go to invoice ${invoiceId}'s address`)
  if (t!.source !== config.payWallet || t!.mint !== config.usdcMint || t!.decimals !== 6) {
    refuse("its payment isn't USDC from the Pay Wallet")
  }
  if (t!.amount !== BigInt(pay!.altBasePrice ?? -1)) {
    refuse(`its payment of ${usd(t!.amount)} isn't what invoice ${invoiceId} costs`)
  }
  if (t!.names.length !== 1 || t!.names[0] !== checkout) refuse("its payment doesn't name the Checkout it advances")
  if (amount > t!.amount) refuse(`it advances ${usd(amount)}, more than the payment`)
  // Paid already, and Bitrefill hasn't seen it yet: never twice.
  const held = await io.account(t!.destination!)
  if (held?.owner === TOKEN_PROGRAM && held.data.length >= 72 && new Reader(held.data.subarray(64)).u64() > 0n) {
    refuse(`invoice ${invoiceId}'s address already holds USDC`)
  }
}

const usd = (micro: bigint) => `$${(Number(micro) / 1e6).toFixed(2)}`
