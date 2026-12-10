import { BitrefillUnavailable, CatalogPage, type Category, PRODUCT_ID, Voucher, VoucherSummary } from "@luckout/api"
import { PublicKey } from "@solana/web3.js"
import { decode as decodeToon } from "@toon-format/toon"
import {
  Cache,
  Clock,
  Config,
  Context,
  Data,
  Deferred,
  Effect,
  Exit,
  flow,
  Layer,
  Option,
  Schedule,
  Schema
} from "effect"
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http"
import { GuestClient } from "./GuestClient.ts"
import { CurrentVisitor, Lookups } from "./Lookups.ts"
import { OrderLogins } from "./OrderLogins.ts"
import { readSetting, settingSavedAt, writeSetting } from "./Settings.ts"
import { Cluster } from "./Solana.ts"

// On mainnet, cards are bought as a guest through Bitrefill's MCP endpoint with the customer's Checkout
// Email, or on their own Bitrefill account once they've connected it (Connect.ts), and each invoice is paid
// in USDC on Solana (`usdc_solana`) from our Pay Wallet (ADR-0015). The API key only reads: a copy of
// the catalog twice a day, which answers browsing, search, the popular cards and logos, and prices. Devnet and a local validator buy Bitrefill's free test cards on REST with its
// own account, since a guest can't buy those; a mainnet server doesn't start without a guest client (main.ts).

const Product = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  country_code: Schema.String,
  country_name: Schema.optional(Schema.String),
  currency: Schema.String,
  /** The brand without its country: "Steam", "Amazon.de", "PlayStation Store". */
  base_name: Schema.optional(Schema.String),
  categories: Schema.optional(Schema.Array(Schema.String)),
  /** "none" for a code; "phone_number" or "account" for top-ups that need one, which we can't send. */
  recipient_type: Schema.optional(Schema.String),
  in_stock: Schema.optional(Schema.Boolean),
  image: Schema.optional(Schema.String),
  logo_background: Schema.optional(Schema.String),
  packages: Schema.optional(
    Schema.Array(Schema.Struct({ value: Schema.String, amount: Schema.optional(Schema.Number) }))
  )
})

/** A card as our catalog copy keeps it: what browsing, search and the popular cards show. */
const Listed = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  country_code: Schema.String,
  country_name: Schema.optional(Schema.String),
  currency: Schema.String,
  base_name: Schema.optional(Schema.String),
  categories: Schema.optional(Schema.Array(Schema.String)),
  image: Schema.optional(Schema.String),
  logo_background: Schema.optional(Schema.String),
  /** The smallest and largest amount Bitrefill sells, in `currency`: what a shop tile shows. */
  faceValues: Schema.optional(Schema.Struct({ min: Schema.Number, max: Schema.Number }))
})
type Listed = typeof Listed.Type
/** A card's smallest and largest amount; named ones ("Dinner for One") have no number to compare. */
const faceValues = (p: typeof Product.Type) => {
  const values = (p.packages ?? []).map((k) => Number(k.value)).filter((n) => n > 0 && n < Infinity)
  return values.length ? { faceValues: { min: Math.min(...values), max: Math.max(...values) } } : {}
}
const listedOf = (p: typeof Product.Type): Listed => ({
  id: p.id,
  name: p.name,
  country_code: p.country_code,
  ...(p.country_name ? { country_name: p.country_name } : {}),
  currency: p.currency,
  ...(p.base_name ? { base_name: p.base_name } : {}),
  ...(p.categories ? { categories: p.categories } : {}),
  ...(p.image ? { image: p.image } : {}),
  ...(p.logo_background ? { logo_background: p.logo_background } : {}),
  ...faceValues(p)
})
/** Lowercase letters and digits, words split by single spaces: "Amazon.de" and "amazon de" read alike. */
const searchable = (s: string) =>
  s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()

const McpProduct = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  country_code: Schema.String,
  currency: Schema.String,
  packages: Schema.Array(Schema.Struct({
    package_value: Schema.String,
    payment_price: Schema.String,
    payment_currency: Schema.Literal("USD")
  })),
  // What Bitrefill's own page for the card shows; steps and terms are HTML.
  subtitles: Schema.optional(Schema.String),
  instructions: Schema.optional(Schema.String),
  termsConditions: Schema.optional(Schema.String),
  ratings: Schema.optional(Schema.Struct({ rating_value: Schema.Number, rating_count: Schema.Number }))
})

const ENTITIES: Record<string, string> = {
  nbsp: " ",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  amp: "&",
  ldquo: "“",
  rdquo: "”",
  lsquo: "‘",
  rsquo: "’",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  bull: "•",
  middot: "·",
  trade: "™",
  reg: "®",
  copy: "©",
  euro: "€",
  pound: "£",
  times: "×"
}
const entity = (m: string, e: string) =>
  e.startsWith("#")
    ? String.fromCodePoint(
      ...[Number(e[1] === "x" || e[1] === "X" ? `0x${e.slice(2)}` : e.slice(1))].filter((n) =>
        Number.isInteger(n) && n > 0 && n <= 0x10ffff
      )
    ) || m
    : ENTITIES[e.toLowerCase()] ?? m
const host = (url: string) => URL.parse(url)?.hostname.replace(/^www\./, "")

/**
 * Bitrefill's HTML (a card's steps and terms) as lines a page can lay out: "# " a title, "1. " a step,
 * "- " an item (two spaces more for each list it sits in), anything else a paragraph. Links keep their
 * words and name their site, never a clickable address; every other tag is dropped.
 */
export const readableText = (html: string) => {
  const lines: Array<string> = []
  const lists: Array<{ ordered: boolean; n: number }> = []
  let text = ""
  let bold = 0
  /** Whether the line so far has any words outside <strong>: an all-bold line is a title. */
  let plain = false
  let link: { href: string; at: number } | undefined
  const end = () => {
    const t = text.replace(/\s+/g, " ").trim()
    const allBold = !plain
    text = ""
    plain = false
    if (!t) return
    const list = lists.at(-1)
    if (list) return void lines.push(`${"  ".repeat(lists.length - 1)}${list.ordered ? `${++list.n}.` : "-"} ${t}`)
    // "Validity:" on its own, or a short all-bold line, titles what follows.
    if (t.length <= 60 && (allBold || /^[^.!?]+:$/.test(t))) return void lines.push(`# ${t.replace(/:$/, "")}`)
    lines.push(t.replace(/^(\d+)[.)]\s+/, "$1. "))
  }
  for (const [, close, tag, attrs, words] of html.matchAll(/<(\/?)([a-zA-Z][\w-]*)([^>]*)>|([^<]+)/g)) {
    if (words !== undefined) {
      const t = words.replace(/&(#?\w+);/g, entity)
      if (t.trim() && bold === 0) plain = true
      text += t
      continue
    }
    const name = tag!.toLowerCase()
    if (name === "ol" || name === "ul") {
      end()
      if (close) lists.pop()
      else lists.push({ ordered: name === "ol", n: 0 })
    } else if (["br", "p", "div", "li", "tr"].includes(name) || /^h\d$/.test(name)) end()
    else if (name === "strong" || name === "b") bold = Math.max(0, bold + (close ? -1 : 1))
    else if (name === "a" && !close) {
      const href = attrs?.match(/href="([^"]*)"/)?.[1]
      link = href ? { href, at: text.length } : undefined
    } else if (name === "a" && link) {
      const words = text.slice(link.at).trim()
      const site = host(link.href)
      // "flipkart.com" or a bare address reads as the site; "here" keeps its word and says where.
      if (site && (!words || /^(https?:\/\/|www\.)|^[\w-]+(\.[\w-]+)+\/?$/i.test(words))) {
        text = text.slice(0, link.at) + site
      } else if (site && !words.toLowerCase().includes(site)) text += ` (${site})`
      link = undefined
    }
  }
  end()
  // Addresses typed out as text read as their site too.
  return lines.map((l) => l.replace(/https?:\/\/[^\s)]+/g, (u) => host(u) ?? u)).join("\n")
}

/** What Bitrefill says about a card besides its prices, for the card's page. */
const about = (p: typeof McpProduct.Type) => {
  const text = (html: string | undefined) => (html && readableText(html)) || undefined
  return {
    subtitle: text(p.subtitles),
    howToRedeem: text(p.instructions),
    terms: text(p.termsConditions),
    ...(p.ratings && p.ratings.rating_count > 0
      ? { rating: { value: p.ratings.rating_value, count: Math.round(p.ratings.rating_count) } }
      : {})
  }
}
const McpPurchase = Schema.Struct({ response: Schema.Struct({ invoice_id: Schema.String }) })
/** A guest invoice to pay in USDC on Solana: exactly `altBasePrice` base units of `contractAddress` (the mint), to `address`. */
const GuestPurchase = Schema.Struct({
  response: Schema.Struct({
    invoice_id: Schema.String,
    invoice_access_token: Schema.String,
    payment_info: Schema.Struct({ address: Schema.String, altBasePrice: Schema.Number, contractAddress: Schema.String })
  })
})
/** What an order says it is: Bitrefill lists a cart's orders in cart order, each with its product and amount. */
const OrderProduct = Schema.optional(Schema.Struct({ id: Schema.String, value: Schema.optional(Schema.Unknown) }))
/** An order's Redemption Data: missing or null until it's delivered. One order's null must not fail its whole cart's read. */
const RedemptionInfo = Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)))
/** One of Bitrefill's times: an ISO string ("2026-11-28T19:49:07.691Z"), missing or null until it happens. */
const Time = Schema.optional(Schema.NullOr(Schema.String))
/** A guest invoice as get-invoice-by-id reads it back: an invoice on a customer's own Bitrefill account reads the same. */
const GuestInvoice = Schema.Struct({
  invoice_status: Schema.String,
  created_time: Time,
  payment_detected_time: Time,
  payment_confirmed_time: Time,
  all_orders_delivered_time: Time,
  /** The payment Bitrefill saw; an unpaid invoice has none. `price` is USD as text ("5.53"). */
  detected_payment_info: Schema.optional(Schema.NullOr(Schema.Struct({
    address: Schema.optional(Schema.NullOr(Schema.String)),
    price: Schema.optional(Schema.Unknown),
    status: Schema.optional(Schema.NullOr(Schema.String)),
    incoming_tx_ids: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
    partial_payment: Schema.optional(Schema.Unknown)
  }))),
  orders: Schema.Array(Schema.Struct({
    order_id: Schema.String,
    status: Schema.String,
    product: OrderProduct,
    redemption_info: RedemptionInfo,
    delivered_time: Time,
    /** `false` on every order so far; what a refunded one says is unknown, so it's read by `flag`. */
    refunded: Schema.optional(Schema.Unknown),
    gift_info: Schema.optional(
      Schema.NullOr(Schema.Struct({ recipient_email: Schema.optional(Schema.NullOr(Schema.String)) }))
    )
  }))
})

/** What Bitrefill says about one of our invoices besides its codes. Times are Bitrefill's, as ISO. */
export interface InvoiceFacts {
  readonly status: string
  readonly created?: string | undefined
  readonly detected?: string | undefined
  readonly confirmed?: string | undefined
  readonly delivered?: string | undefined
  /** The payment it saw: to where, how much (USD, "5.53"), its state, the transactions it counted, and whether it took it as partial. */
  readonly payment?: {
    readonly address?: string | undefined
    readonly price?: string | undefined
    readonly status?: string | undefined
    readonly txIds: ReadonlyArray<string>
    readonly partial: boolean
  } | undefined
  readonly orders: ReadonlyArray<
    { readonly status: string; readonly delivered?: string | undefined; readonly refunded?: boolean | undefined }
  >
  /** Each order's gift recipient (a guest's Checkout Email): to compare, never to keep. */
  readonly recipients: ReadonlyArray<string>
}

/** A yes or no Bitrefill may write as a boolean, a number or a word; undefined when it's neither. */
export const flag = (v: unknown): boolean | undefined =>
  typeof v === "boolean"
    ? v
    : typeof v === "number"
    ? v !== 0
    : typeof v === "string"
    ? /^(true|yes|1|refunded|full|partial)$/i.test(v.trim())
      ? true
      : /^(false|no|0|none|)$/i.test(v.trim())
      ? false
      : undefined
    : undefined

const when = (t: string | null | undefined) => t && !Number.isNaN(Date.parse(t)) ? new Date(t).toISOString() : undefined

export const factsOf = (i: typeof GuestInvoice.Type): InvoiceFacts => {
  const p = i.detected_payment_info
  return {
    status: i.invoice_status,
    created: when(i.created_time),
    detected: when(i.payment_detected_time),
    confirmed: when(i.payment_confirmed_time),
    delivered: when(i.all_orders_delivered_time),
    payment: p
      ? {
        address: p.address ?? undefined,
        price: typeof p.price === "string" || typeof p.price === "number" ? String(p.price) : undefined,
        status: p.status ?? undefined,
        txIds: p.incoming_tx_ids ?? [],
        partial: flag(p.partial_payment) === true
      }
      : undefined,
    orders: i.orders.map((o) => ({ status: o.status, delivered: when(o.delivered_time), refunded: flag(o.refunded) })),
    recipients: i.orders.flatMap((o) => o.gift_info?.recipient_email ? [o.gift_info.recipient_email] : [])
  }
}

/** Bitrefill counted our payment, `signature`, on the invoice. */
export const paymentSeen = (f: Pick<InvoiceFacts, "payment">, signature: string) =>
  f.payment?.txIds.includes(signature) ?? false

/**
 * Bitrefill's word on refunding an invoice's failed orders (all its undelivered ones when the invoice itself failed):
 * "yes" when it says each is refunded, "no" when it says one isn't, else "unknown".
 */
export const refundWord = (f: Pick<InvoiceFacts, "status" | "orders">): "yes" | "no" | "unknown" => {
  const failed = f.orders.filter((o) =>
    GUEST_FAILED.test(f.status) ? o.status !== "delivered" : GUEST_FAILED.test(o.status)
  )
  const said = failed.map((o) => /^refunded$/i.test(o.status) ? true : o.refunded)
  return failed.length === 0
    ? "unknown"
    : said.every((r) => r === true)
    ? "yes"
    : said.some((r) => r === false)
    ? "no"
    : "unknown"
}
/** USDC on Solana: the only coin a guest invoice is paid in (ADR-0015), from the Pay Wallet. */
const SOLANA_USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
/** A Solana address: 32 bytes in base58. */
const solanaAddress = (s: string) => {
  try {
    return new PublicKey(s).toBase58() === s
  } catch {
    return false
  }
}
/** A guest invoice that ended without delivering; anything else unfinished is still on its way. */
const GUEST_FAILED = /expired|refunded|blocked|error|failed|cancel/i
const Invoice = Schema.Struct({
  id: Schema.String,
  status: Schema.String,
  orders: Schema.Array(Schema.Struct({
    id: Schema.String,
    redemption_info: RedemptionInfo
  }))
})
const data = <A, I>(s: Schema.Codec<A, I>) => Schema.Struct({ data: s })

/** Redemption Data exactly as Bitrefill sends it (code, link, pin, instructions…). */
export type Redemption = Readonly<Record<string, unknown>>

/** One card of an order: its product and amount. */
export interface Card {
  readonly id: string
  readonly value: string
}

/** Where one card of an invoice is. */
export type CardDelivery =
  | { readonly _tag: "Delivered"; readonly orderId: string; readonly redemption: Redemption }
  /** Bitrefill definitely did not deliver it, so it can be failed and refunded. */
  | { readonly _tag: "Failed"; readonly reason: string }
  /** Not yet: still on its way, or not found in the invoice (a human looks once the retries run out). */
  | { readonly _tag: "Pending" }

/**
 * Each card's order in an invoice. A card delivered in an earlier round (`orderId`, saved by Purchases) takes the order
 * it holds, wherever Bitrefill lists it now, and no other. The rest take the first order left with the card's product
 * and amount; an order that names no product (Bitrefill's REST invoices) is taken by its place in the cart, which is
 * the order Bitrefill keeps.
 */
export const matchOrders = <
  O extends {
    readonly product?: { readonly id: string; readonly value?: unknown } | undefined
    readonly order_id?: string
    readonly id?: string
  }
>(
  cards: ReadonlyArray<Card & { readonly orderId?: string | undefined }>,
  orders: ReadonlyArray<O>
): Array<O | undefined> => {
  const taken = new Set<number>()
  const held = cards.map((card) => {
    const k = card.orderId === undefined ? -1 : orders.findIndex((o) => (o.order_id ?? o.id) === card.orderId)
    if (k >= 0) taken.add(k)
    return k
  })
  return cards.map((card, i) => {
    if (card.orderId !== undefined) return held[i]! >= 0 ? orders[held[i]!] : undefined
    let k = orders.findIndex((o, j) =>
      !taken.has(j) && o.product?.id === card.id &&
      (o.product.value === undefined || String(o.product.value) === card.value)
    )
    if (k < 0 && !taken.has(i) && orders[i] && !orders[i].product) k = i
    if (k < 0) return undefined
    taken.add(k)
    return orders[k]
  })
}

export type Order =
  | { readonly _tag: "Ordered"; readonly invoiceId: string }
  /** A guest invoice, unpaid: pay exactly `amount` (USDC base units) to `payTo` on Solana; read it back with `accessToken`. */
  | {
    readonly _tag: "Invoiced"
    readonly invoiceId: string
    readonly accessToken: string
    readonly payTo: string
    readonly amount: number
  }
  /** Our USD credit can't cover it; nothing was created or paid, so it can be ordered again later. */
  | { readonly _tag: "NoCredit"; readonly reason: string }
  /** Bitrefill refused before creating or paying anything. */
  | { readonly _tag: "Refused"; readonly reason: string }

/** Who an order is placed for: a guest with their Checkout Email, or the customer's own Bitrefill login (Connect.ts). */
/** A guest with the customer's Checkout Email (their orders on their own guest login, OrderLogins.ts), or their own Bitrefill login. */
export type Buyer = { readonly email: string; readonly account: string } | { readonly token: string }

/** Bitrefill's words for a balance that can't cover an order. */
const NO_CREDIT = /balance|insufficient|not enough|top ?up/i
/** Bitrefill's words for an order past its limit (`purchase_limit_reached`): nothing was created or paid. */
export const ORDER_LIMIT = /purchase[_ ]?limit/i

const DAY_MS = 24 * 60 * 60 * 1000
/** Bitrefill takes this many invoices from our account in any 24 hours. */
export const ORDERS_PER_DAY = 15
/**
 * How many orders the last 24 hours used, counting `inFlight` ones about to be placed, and when they're
 * all used, when the next fits: each invoice frees its slot 24 hours after it was created.
 */
export const orderRoom = (invoices: ReadonlyArray<number>, inFlight: number, now: number) => {
  const recent = invoices.filter((t) => t > now - DAY_MS).sort((a, b) => a - b)
  const over = recent.length + inFlight - ORDERS_PER_DAY
  return { used: recent.length + inFlight, reopensAt: over < 0 ? undefined : (recent[over] ?? now) + DAY_MS }
}
export type OrderRoom = ReturnType<typeof orderRoom>

/** Bitrefill refused before creating or paying anything (e.g. balance too low). */
class Rejected extends Data.TaggedError("Rejected")<{ readonly reason: string }> {}
// Only codes that mean "rejected before anything was paid" count as a refusal. Anything else,
// including codes we haven't seen, is an unknown outcome left to the reconciler: guessing
// "not paid" would refund the customer for a voucher we may already have paid for.
const REFUSED_BEFORE_PAYMENT = new Set(["INVALID_INPUT", "PRODUCT_NOT_FOUND", "NOT_FOUND", "OUT_OF_STOCK"])
// HTTP statuses that mean the MCP endpoint turned the request away without running the tool.
const REFUSED_STATUS = new Set([400, 401, 403, 404, 429])
const httpStatus = (e: unknown) => HttpClientError.isHttpClientError(e) ? e.response?.status ?? 0 : 0
/** Bitrefill turned a REST request away for its rate limit: how long it asked us to wait, and what it said. */
class RestLimited extends Data.TaggedError("RestLimited")<{ readonly waitMs: number; readonly detail: string }> {}
/** The headers that say which of Bitrefill's limits a 429 was, logged with it. */
const LIMIT_HEADERS = ["ratelimit-policy", "ratelimit-limit", "ratelimit-remaining", "ratelimit-reset", "retry-after"]
/**
 * How long a 429 asks us to wait: its Retry-After (seconds, or a date), else until its window resets (RateLimit-Reset,
 * in seconds), else a minute; never under a second or over an hour.
 */
export const limitWait = (headers: Readonly<Record<string, string | undefined>>, now: number) => {
  const after = headers["retry-after"]?.trim()
  const reset = headers["ratelimit-reset"]?.trim()
  const ms = after && /^\d+$/.test(after)
    ? Number(after) * 1000
    : after && Number.isFinite(Date.parse(after))
    ? Date.parse(after) - now
    : reset && /^\d+$/.test(reset)
    ? Number(reset) * 1000
    : 60_000
  return Math.min(Math.max(ms, 1_000), 3_600_000)
}
/** A refusal with its status and the start of Bitrefill's reply, which says why (e.g. purchase_limit_reached). */
const refusal = (e: unknown) =>
  (HttpClientError.isHttpClientError(e) && e.response ? e.response.text : Effect.succeed("")).pipe(
    Effect.orElseSucceed(() => ""),
    Effect.flatMap((body) =>
      Effect.fail(new Rejected({ reason: `HTTP ${httpStatus(e)} ${body.slice(0, 300)}`.trim() }))
    )
  )

// A visitor's lookup goes on their own guest login when they can have one (Lookups.ts), counted against it alone.
// Otherwise it takes the shared allowance below, on our API key: MCP allows 30 calls a minute per key. A mainnet server
// needs a guest client to start (main.ts), so there the key makes only these price lookups (drop that check and the key
// buys too, and these numbers need another look): orders and delivery polls use the customer's own guest login
// (OrderLogins.ts), the shared guest login, or the customer's own Bitrefill account, each with its own limit. The catalog copy is read over REST twice a day (COPY_PAGE_GAP), which isn't
// counted here: the documented 30 is MCP's. The numbers are the admins' (LookupSettings.shared; the defaults in
// DEFAULT_LOOKUPS), never past 27 together, leaving 3 spare.
// A purchase's price check may use 24, browsing (catalog pages, quotes) at most 16, so browsing can never starve a
// purchase. Of browsing's 16, refreshing a price we could already show stops while 6 are left, kept for cards never
// priced yet. A page for a card no listing knows (see `isListed`) looks it up from 3 more of its own: the first 3 such
// ids in any minute get Bitrefill's answer (a 404 if it doesn't have them), and any more answer busy, unasked (or 404
// if Bitrefill already said so, see `missing`). So a card newer than our catalog copy still loads, and made-up ids
// can't use up anyone else's lookups. Each limit counts the lookups sent in the last 60 seconds, however Bitrefill's
// minute falls.
/**
 * How old a price may be. A quote (what the customer confirms) and Buy take one at most a minute old. A card's page
 * may show one up to 10 minutes old. When the minute's lookups are used up or Bitrefill doesn't answer, pages and
 * quotes show the last one we had, up to an hour old, instead of failing. That's safe because no purchase is priced
 * from those: Buy takes a price at most a minute old, or looks one up live on the whole budget, and the most the
 * contract debits is the Maximum Price the customer confirmed (`max_debit`, ADR-0007).
 */
const FRESH_PRICE_MS = 60_000
const PAGE_PRICE_MS = 10 * 60_000
const LAST_PRICE_MS = 60 * 60_000
/** How long a card no listing knows answers 404 unasked after Bitrefill said it doesn't have it: short, as it may add it. */
const NOT_FOUND_MS = 10 * 60_000
/** What `voucher` fails with for a card Bitrefill doesn't sell: the card's page answers 404 for it. */
export const NO_SUCH_VOUCHER = "No such voucher"
/** What `voucher` fails with when no lookup can be sent this minute; Purchases doesn't count it as a missing card. */
const PRICES_BUSY = "Prices are busy right now; try again in a minute"
/** The same, for a card no listing knows: it may be a mistyped link, which we can't tell until the minute is over. */
const UNKNOWN_BUSY =
  "Prices are busy right now, so we couldn't check this card. If you typed its link, check it; otherwise try again in a minute."
/** Bitrefill's answer for a card it doesn't have: "Product 'x' was not found.", or a tool error coded so. */
const NO_SUCH_PRODUCT = /was not found|NOT_FOUND/
/** The least time between two delivery polls on the shared guest login, for `perMinute` a minute across all purchases. */
export const guestPollGap = (perMinute: number) => Math.ceil(60_000 / perMinute)
/** When the next shared guest delivery poll may go out, given when the last one was allowed to and the gap. */
export const nextGuestPoll = (lastAt: number, now: number, gap: number) => Math.max(now, lastAt + gap)
/** What a customer chose to filter the catalog by; nothing chosen lists everything. */
export interface BrowseOptions {
  readonly q?: string | undefined
  readonly country?: string | undefined
  readonly category?: Category | undefined
  readonly start?: number | undefined
}

/**
 * Bitrefill's categories behind each of the shop's. Bitrefill refuses a whole request naming one it
 * doesn't know (music, pizza, voucher and other aren't), so only names checked against its API go here.
 */
const CATEGORY_MAP: Record<Category, ReadonlyArray<string>> = {
  shopping: [
    "online-marketplaces",
    "department-stores",
    "ecommerce",
    "retail",
    "apparel",
    "electronics",
    "home",
    "health-beauty",
    "cosmetics",
    "sports-n-outdoors",
    "gifts",
    "multi-brand"
  ],
  food: ["food", "restaurants", "groceries", "food-delivery"],
  games: ["games", "game-stores"],
  entertainment: ["entertainment", "streaming", "experiences"],
  travel: ["travel", "accommodation", "flights", "online-travel-agencies", "cruises", "transportation"]
}
/** EU members: Bitrefill's Europe-wide cards ("EU") work in each of them too. */
const EU_MEMBERS = new Set(
  "AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE".split(" ")
)
/** Whose cards work in a country: its own, Europe-wide ones in an EU member, and worldwide ones ("XI"). */
export const regionsFor = (country: string) => [country, ...(EU_MEMBERS.has(country) ? ["EU"] : []), "XI"]

/** "All" is every gift card: these plus the rest, but not phone credit (pin, refill, data), which would fill the first pages. */
const ALL_GIFT_CARDS = [...Object.values(CATEGORY_MAP).flat(), "pets", "pharmacy", "payment-cards"]
/** Bitrefill's page size. */
const PAGE = 50
/**
 * Between two pages of the catalog copy: about 40 a minute, under the 60 a minute and 1,000 an hour Bitrefill documents
 * for its product list (its headers said 120 a minute on 2026-12-05), so the copy of about 120 pages takes 3 minutes.
 */
const COPY_PAGE_GAP = "1500 millis"
/** How often the catalog is copied; a restart keeps a copy younger than this and copies again once it's due. */
const COPY_EVERY_MS = 12 * 60 * 60_000
/** The most of Bitrefill's rate-limit refusals one copy waits out before it gives up until the next try. */
const COPY_REFUSALS = 5
/** Cards on one page of browsing, and the most one search returns. */
const BROWSE_PAGE = 48
const SEARCH_LIMIT = 50

/**
 * The brands customers look for first, most wanted first. Bitrefill has no popularity data, so this list
 * is ours. Each pattern matches Bitrefill's brand name (`base_name`), leaving out look-alikes (Applebee's,
 * Steamrex), subscriptions, Uber's vouchers in another country's currency, and Riot's Latin America cards,
 * which Bitrefill marks worldwide. A country gets whichever of these Bitrefill sells there.
 */
const POPULAR_BRANDS: ReadonlyArray<RegExp> = [
  // Known everywhere.
  /^amazon(\.[a-z.]+)?$/i,
  /^steam( usd)?$/i,
  /^(apple( itunes| sa)?|app store & itunes( uae)?)$/i,
  /^google play\b/i,
  /^(sony )?playstation( store)?$/i,
  /^xbox( live)?$/i,
  /^netflix\b/i,
  /^uber( eats| money [a-z]{3})?$/i,
  /^airbnb\b/i,
  // Each country's own favourites (India's lead its row: LOCAL_FIRST).
  /^tesco\b/i,
  /^argos\b/i,
  /^deliveroo\b/i,
  /^just eat\b/i,
  /^zalando\b/i,
  /^media ?markt\b/i,
  /^lieferando\b/i,
  /^target\b/i,
  /^best buy\b/i,
  /^tim hortons\b/i,
  /^woolworths\b/i,
  /^coles\b/i,
  /^shopee\b/i,
  /^grab/i,
  /^carrefour\b/i,
  /^ikea\b/i,
  // Then games and other brands people know.
  /^nintendo eshop\b/i,
  /^roblox\b/i,
  /^valorant\b(?!.*latam)/i,
  /^league of legends\b(?!.*latam)/i,
  /^fortnite\b/i,
  /^minecraft\b/i,
  /^pubg\b/i,
  /^razer gold\b/i,
  /^starbucks\b/i,
  /^hotels\.com\b/i,
  /^nike\b/i,
  /^adidas\b/i,
  /^sephora\b/i,
  /^decathlon\b/i,
  /^disney\b/i
]
const POPULAR_LIMIT = 12
/**
 * Where people know their own brands better than global ones, these lead the country's row, most wanted first, before
 * POPULAR_BRANDS. India has no Amazon gift card on Bitrefill (only Prime and Fresh), so none is listed.
 */
const LOCAL_FIRST: Readonly<Record<string, ReadonlyArray<RegExp>>> = {
  IN: [
    /^swiggy\b/i,
    /^zomato\b/i,
    /^flipkart\b/i,
    /^myntra\b/i,
    /^blinkit\b/i,
    /^bookmyshow\b/i,
    /^makemytrip\b/i,
    /^bigbasket\b/i
  ]
}

interface Branded {
  readonly name: string
  readonly base_name?: string | undefined
  readonly country_code: string
  readonly categories?: ReadonlyArray<string> | undefined
}
const grouped = <P extends Branded>(cards: ReadonlyArray<P>, patterns: ReadonlyArray<RegExp>) =>
  patterns.map((brand) => cards.filter((p) => brand.test(p.base_name ?? p.name)))
/** Gift cards grouped by popular brand: in POPULAR_BRANDS order, and each LOCAL_FIRST country's own. */
export const popularBrands = <P extends Branded>(cards: ReadonlyArray<P>) => ({
  all: grouped(cards, POPULAR_BRANDS),
  local: Object.fromEntries(Object.entries(LOCAL_FIRST).map(([c, patterns]) => [c, grouped(cards, patterns)]))
})

/**
 * Up to 12 popular cards, one per brand: the country's own card, else a Europe-wide one in an EU member,
 * else a worldwide one (as regionsFor). With no country, worldwide cards only.
 */
export const pickPopular = <P extends Branded>(
  brands: ReturnType<typeof popularBrands<P>>,
  country?: string,
  category?: Category
) => {
  const regions = country ? regionsFor(country) : ["XI"]
  const cats = category ? CATEGORY_MAP[category] : undefined
  const picks: Array<P> = []
  for (const brand of [...(country ? brands.local[country] ?? [] : []), ...brands.all]) {
    const cards = cats ? brand.filter((p) => (p.categories ?? []).some((c) => cats.includes(c))) : brand
    const pick = regions.map((r) => cards.find((p) => p.country_code === r)).find((p) => p !== undefined)
    // A local favourite may match a global pattern too: once is enough.
    if (pick && !picks.includes(pick)) picks.push(pick)
    if (picks.length === POPULAR_LIMIT) break
  }
  return picks
}

/**
 * Bitrefill's own test merchants, listed among real cards: its fictional Syldavia (filed as KN) and its testers.
 * A real brand with "test" in its name (Test Kitchen Philippines) isn't one.
 */
export const isTestMerchant = (p: { readonly id: string; readonly name: string; readonly country_code: string }) =>
  p.id.endsWith("-syldavia") || (p.country_code === "KN" && /test/i.test(`${p.id} ${p.name}`))

/** Only cards delivered as a code can be bought here: top-ups need a phone number or account we can't send. */
const sellable = (
  p: {
    id: string
    name: string
    country_code: string
    recipient_type?: string | undefined
    in_stock?: boolean | undefined
  }
) => (p.recipient_type ?? "none") === "none" && p.in_stock !== false && !isTestMerchant(p)

/**
 * A CSS hex colour: "#" and 3, 4, 6 or 8 hex digits. A card's `logo_background` ends up in a `background` style
 * on every shop tile, where anything else (a `url(...)`, say) would make each visitor's browser fetch an
 * address of someone else's choosing.
 */
const HEX_COLOUR = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i

/** "5.53" → 5_530_000, with no floating point (ADR-0004). */
export const usdToMicro = (usd: string): number => {
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(usd)
  if (!m) throw new Error(`Not a USD amount: ${usd}`)
  return Number(m[1]) * 1_000_000 + Number((m[2] ?? "").padEnd(6, "0"))
}

/** The contract refuses purchases under 0.5 USDC (MIN_REFERENCE_PRICE), so smaller amounts are never offered. */
export const MIN_PRICE = 500_000
export const forSale = <P extends { priceMicroUsdc: number }>(packages: ReadonlyArray<P>) =>
  packages.filter((p) => p.priceMicroUsdc >= MIN_PRICE)
/** Amounts Bitrefill sells that Luckout can't, because they're under the minimum. */
export const tooSmall = <P extends { priceMicroUsdc: number }>(packages: ReadonlyArray<P>) =>
  packages.filter((p) => p.priceMicroUsdc < MIN_PRICE)

export class Bitrefill extends Context.Service<Bitrefill, {
  /** Orders are guest invoices paid from the Pay Wallet (ADR-0015), not store credit. */
  readonly guest: boolean
  search(q: string): Effect.Effect<ReadonlyArray<VoucherSummary>, BitrefillUnavailable>
  /** The catalog a page at a time, filtered only by what the customer chose. */
  browse(opts: BrowseOptions): Effect.Effect<CatalogPage, BitrefillUnavailable>
  /** Up to 12 popular cards that work in `country` (see pickPopular); none on testnet or before the first catalog copy. */
  popular(country?: string, category?: Category): Effect.Effect<ReadonlyArray<VoucherSummary>>
  /** A card's logo and its brand colour, from our catalog copy: nothing if it isn't there (yet). */
  logo(id: string): { readonly image?: string; readonly background?: string }
  /** Every card our catalog copy lists, by id; asks Bitrefill nothing. The shop is still loading before the first copy. */
  listings(): Effect.Effect<ReadonlyArray<string>, BitrefillUnavailable>
  /**
   * A card as our catalog copy lists it, or undefined when the copy hasn't got it (it may still be real: see `voucher`);
   * asks Bitrefill nothing. The shop is still loading before the first copy.
   */
  listing(id: string): Effect.Effect<VoucherSummary | undefined, BitrefillUnavailable>
  /**
   * Packages with their current USD price, the Reference Price (see FRESH_PRICE_MS for how current). `purchase`: a
   * customer is buying, so the lookup may use the whole budget, not just browsing's share. `page`: only to show on the
   * card's page, so a price up to 10 minutes old will do.
   */
  voucher(
    id: string,
    options?: { readonly purchase?: boolean; readonly page?: boolean }
  ): Effect.Effect<Voucher, BitrefillUnavailable>
  /**
   * Orders a card. With guest checkout it's an unpaid invoice to pay from the Pay Wallet, placed as a guest
   * with the customer's Checkout Email or on their own Bitrefill account; otherwise it's paid at once from the
   * USD balance. Save the invoice before going on.
   */
  order(cards: ReadonlyArray<Card>, buyer?: Buyer): Effect.Effect<Order, BitrefillUnavailable>
  /**
   * Polls an invoice for up to ~1 minute, until every card is delivered or failed, and says where each of `cards` is,
   * with what else Bitrefill said about it (a guest invoice only: one on our own account has no payment of ours).
   * A guest invoice needs its access token; `account`'s own guest login polls it when it can (OrderLogins.ts).
   */
  delivery(
    invoiceId: string,
    accessToken: string | undefined,
    cards: ReadonlyArray<Card>,
    account?: string
  ): Effect.Effect<
    { readonly cards: ReadonlyArray<CardDelivery>; readonly invoice?: InvoiceFacts | undefined },
    BitrefillUnavailable
  >
  /** Reads a guest invoice once: what Bitrefill says about it besides its codes. */
  invoice(invoiceId: string, accessToken: string): Effect.Effect<InvoiceFacts, BitrefillUnavailable>
  /** Bitrefill's order limit with `inFlight` orders about to be placed (see orderRoom); undefined if its invoices can't be read. */
  orderLimit(inFlight: number): Effect.Effect<OrderRoom | undefined>
}>()("luckout/Bitrefill") {
  static readonly layer = Layer.effect(
    Bitrefill,
    Effect.gen(function*() {
      const apiKey = yield* Config.option(Config.Redacted("BITREFILL_API_KEY"))
      const restUrl = yield* Config.String("BITREFILL_API_URL").pipe(Config.withDefault("https://api.bitrefill.com/v2"))
      // Off mainnet only Bitrefill's free test cards are sold.
      const testnet = (yield* Cluster) !== "mainnet"
      const isTest = (id: string) => testnet && id.startsWith("test-")
      // Our OAuth client for guest checkout (ADR-0012), renewed by itself (GuestClient.ts).
      const guestLogin = yield* GuestClient
      const guest = !testnet && guestLogin.newest() !== undefined
      const lookups = yield* Lookups
      const allowance = () => lookups.settings().shared
      const orderLogins = yield* OrderLogins

      const http = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk)
      const base = http.pipe(
        HttpClient.mapRequest(Option.isSome(apiKey) ? HttpClientRequest.bearerToken(apiKey.value) : (r) => r)
      )
      const rest = base.pipe(
        HttpClient.mapRequest(flow(HttpClientRequest.prependUrl(restUrl), HttpClientRequest.acceptJson)),
        HttpClient.timeout("15 seconds")
      )
      // A timed-out buy is an unknown outcome (left to the reconciler), so this one is generous.
      const mcpClient = base.pipe(HttpClient.timeout("45 seconds"))
      // A guest's calls carry the guest login instead of the API key.
      const guestClient = http.pipe(HttpClient.timeout("45 seconds"))
      const mcpUrl = new URL("/mcp", restUrl).href
      // Only reads are retried: retrying a purchase could buy twice.
      const retry = <A, E>(self: Effect.Effect<A, E>) =>
        Effect.retry(self, { schedule: Schedule.exponential(200), times: 3 })

      const unavailable = (cause: unknown) =>
        new BitrefillUnavailable({
          message: Option.isNone(apiKey) ? "BITREFILL_API_KEY is not set" : `Bitrefill request failed: ${cause}`
        })

      // A 429 is logged with the headers that say which limit it was, and never retried at once: whoever asked waits as
      // long as Bitrefill said (RestLimited) or gives up. Anything else is retried 3 times, quickly.
      const limited = (path: string, e: HttpClientError.HttpClientError) =>
        (e.response ? e.response.text : Effect.succeed("")).pipe(
          Effect.orElseSucceed(() => ""),
          Effect.flatMap((body) =>
            Effect.map(Clock.currentTimeMillis, (now) => {
              const h: Readonly<Record<string, string | undefined>> = e.response?.headers ?? {}
              const said = LIMIT_HEADERS.filter((k) => h[k] !== undefined).map((k) => `${k}: ${h[k]}`).join(", ")
              return new RestLimited({
                waitMs: limitWait(h, now),
                detail: `HTTP 429 on ${path} (${said || "no rate-limit headers"}) ${body.slice(0, 200)}`.trim()
              })
            })
          ),
          Effect.tap((l) =>
            Effect.logWarning(
              `Bitrefill refused a request for its rate limit: ${l.detail}; waiting ${Math.ceil(l.waitMs / 1000)} s`
            )
          ),
          Effect.flatMap((l) => Effect.fail(l))
        )
      const restGet = <A, I>(path: string, schema: Schema.Codec<A, I>, urlParams?: Record<string, string>) =>
        rest.get(path, urlParams ? { urlParams } : undefined).pipe(
          Effect.flatMap(HttpClientResponse.schemaBodyJson(data(schema))),
          Effect.map((r) => r.data),
          Effect.catchIf(
            (e): e is HttpClientError.HttpClientError =>
              HttpClientError.isHttpClientError(e) && e.response?.status === 429,
            (e) => limited(path, e)
          ),
          Effect.retry({ schedule: Schedule.exponential(200), times: 3, while: (e) => !(e instanceof RestLimited) }),
          Effect.mapError((e) => e instanceof RestLimited ? e : unavailable(e))
        )
      const get = <A, I>(path: string, schema: Schema.Codec<A, I>, urlParams?: Record<string, string>) =>
        restGet(path, schema, urlParams).pipe(
          Effect.mapError((e) => e instanceof RestLimited ? unavailable(e.detail) : e)
        )

      // MCP tools reply over SSE with one text result: JSON for buy-products, TOON for the rest.
      // With `token` (a guest login) the call is a guest's; otherwise it's the API key's.
      const mcp = <A, I>(name: string, args: object, schema: Schema.Codec<A, I>, token?: string) =>
        HttpClientRequest.post(mcpUrl).pipe(
          HttpClientRequest.setHeader("Accept", "application/json, text/event-stream"),
          HttpClientRequest.bodyJsonUnsafe({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: args }
          }),
          token === undefined ? mcpClient.execute : (r) => guestClient.execute(HttpClientRequest.bearerToken(r, token)),
          Effect.flatMap((r) => r.text),
          Effect.catch((e): Effect.Effect<never, Rejected | BitrefillUnavailable> =>
            REFUSED_STATUS.has(httpStatus(e)) ? refusal(e) : Effect.fail(unavailable(e))
          ),
          Effect.flatMap((body) =>
            Effect.try({
              try: () => {
                const line = body.split("\n").find((l) => l.startsWith("data: ")) ?? body
                const { result, error } = JSON.parse(line.replace(/^data: /, ""))
                const text: string = result?.content?.[0]?.text ?? ""
                const parse = () => text.trimStart().startsWith("{") ? JSON.parse(text) : decodeToon(text)
                if (error) throw new Error(`${name}: ${error.message}`)
                if (result?.isError) {
                  // Tool errors read like `error: Balance too low / code: INVALID_INPUT`.
                  const e = (() => {
                    try {
                      return parse()
                    } catch {
                      return {}
                    }
                  })() as { error?: string; code?: string }
                  if ((e.code && REFUSED_BEFORE_PAYMENT.has(e.code)) || ORDER_LIMIT.test(text)) {
                    throw new Rejected({ reason: `${e.error ?? text} (${e.code})` })
                  }
                  throw new Error(`${name}: ${text}`)
                }
                return parse()
              },
              catch: (e) => e instanceof Rejected ? e : unavailable(e)
            })
          ),
          Effect.flatMap((u) => Schema.decodeUnknownEffect(schema)(u).pipe(Effect.mapError(unavailable)))
        )

      // The guest login is renewed at once when Bitrefill stops taking it (a 401 means the tool didn't run, so the call
      // is safe to make again).
      const asGuest = <A, I>(name: string, args: object, schema: Schema.Codec<A, I>) => {
        const once = (renew: boolean) =>
          Effect.flatMap(guestLogin.token(renew), (token) => mcp(name, args, schema, token))
        return once(false).pipe(
          Effect.catchTag("Rejected", (e) => e.reason.startsWith("HTTP 401") ? once(true) : Effect.fail(e))
        )
      }

      // Every delivery polled on the shared guest login, which Bitrefill allows 30 calls a minute, is spaced from the
      // others (OrderLoginSettings.sharedPolls, 20 a minute by default), so however many cards are on their way they
      // leave the rest free for placing orders. A customer's own login is counted by OrderLogins instead.
      // ponytail: one process, in memory (ADR-0006); a shared limiter if the server ever scales out.
      let pollAt = 0
      const pollSlot = Effect.suspend(() => {
        const now = Date.now()
        pollAt = nextGuestPoll(pollAt, now, guestPollGap(orderLogins.settings().sharedPolls))
        return Effect.sleep(pollAt - now)
      })

      // A customer's guest order or delivery check goes on their own guest login when they can have one, so it never
      // waits behind anyone else's. Without one it goes on the shared guest login, a delivery check in its turn (`poll`).
      // A 401 means the tool didn't run: the login is dropped and the call made once more, on a new login or the shared one.
      const asCustomer = <A, I>(
        account: string | undefined,
        poll: boolean,
        name: string,
        args: object,
        schema: Schema.Codec<A, I>
      ) => {
        const shared = Effect.suspend(() => {
          if (account !== undefined) orderLogins.shared()
          return poll ? Effect.andThen(pollSlot, asGuest(name, args, schema)) : asGuest(name, args, schema)
        })
        if (account === undefined) return shared
        const once = (again: boolean): Effect.Effect<A, Rejected | BitrefillUnavailable> =>
          Effect.flatMap(
            orderLogins.login(account),
            (token) =>
              token === undefined ? shared : mcp(name, args, schema, token).pipe(
                Effect.catchTag("Rejected", (e) => {
                  if (!e.reason.startsWith("HTTP 401")) return Effect.fail(e)
                  orderLogins.drop(account)
                  return again ? shared : once(true)
                })
              )
          )
        return once(false)
      }

      const images = (p: { image?: string | undefined; logo_background?: string | undefined }) => ({
        ...(p.image ? { image: p.image } : {}),
        // Bitrefill's string is used only if it is a colour (HEX_COLOUR); otherwise the card goes without one.
        ...(p.logo_background && HEX_COLOUR.test(p.logo_background) ? { background: p.logo_background } : {})
      })

      /** Cards Bitrefill priced (or a testnet search showed) since the server started: real, whether or not our catalog copy has them yet. */
      const listed = new Set<string>()
      const summary = (p: Listed) => {
        listed.add(p.id)
        return new VoucherSummary({
          id: p.id,
          name: p.name,
          countryCode: p.country_code,
          ...(p.country_name ? { countryName: p.country_name } : {}),
          currency: p.currency,
          ...images(p),
          ...(p.faceValues ? { faceValues: p.faceValues } : {})
        })
      }

      // Our own copy of the gift-card catalog (about 100 pages), refreshed twice a day. Browsing, search, the popular
      // cards and logos are all answered from it, so no visitor's request reaches Bitrefill's product list, whose limits
      // (60 a minute, 1,000 an hour) every visitor would otherwise share. It's saved with the settings too, so a restart
      // (every deploy) starts with it instead of waiting for the next copy. Testnet sells only test cards, so it has none.
      // ponytail: a card Bitrefill adds shows in browsing and search only after the next copy (its own page loads at once).
      const Catalog = Schema.Array(Listed)
      let catalog: ReadonlyArray<Listed> = []
      /** What a search matches for each card of the copy, in the same order: its name, brand, id and country, each word after a space. */
      let texts: ReadonlyArray<string> = []
      let brands: ReturnType<typeof popularBrands<Listed>> = { all: [], local: {} }
      /** Each card's logo, from the same copy: Bitrefill's price lookup (MCP) has none. */
      let logos = new Map<string, ReturnType<typeof images>>()
      /** The copy's cards by id. */
      let byId = new Map<string, Listed>()
      const keep = (cards: ReadonlyArray<Listed>) => {
        catalog = cards
        byId = new Map(cards.map((c) => [c.id, c]))
        texts = cards.map((c) => ` ${searchable(`${c.name} ${c.base_name ?? ""} ${c.id} ${c.country_name ?? ""}`)}`)
        brands = popularBrands(cards)
        // A saved copy passes the same check as a fresh one: a colour saved before the check existed isn't trusted either.
        logos = new Map(cards.map((c) => [c.id, images(c)]))
      }
      keep(yield* readSetting("catalog", Catalog, []))
      // When Bitrefill turns a page away for its rate limit, the copy waits as long as it said and asks for the same page
      // again, up to COPY_REFUSALS times; past that it gives up until the next try, keeping the copy it had.
      const copyCatalog = Effect.gen(function*() {
        const cards: Array<Listed> = []
        let refusals = 0
        for (let start = 0, first = true;; first = false) {
          if (!first) yield* Effect.sleep(COPY_PAGE_GAP)
          const page = yield* restGet("/products", Schema.Array(Product), {
            start: String(start),
            limit: String(PAGE),
            category: ALL_GIFT_CARDS.join(",")
          }).pipe(
            Effect.catchTag("RestLimited", (l) =>
              ++refusals > COPY_REFUSALS
                ? Effect.fail(unavailable(`${l.detail}; turned away ${COPY_REFUSALS} times in one copy`))
                : Effect.as(Effect.sleep(l.waitMs), undefined))
          )
          if (!page) continue
          cards.push(...page.filter(sellable).map(listedOf))
          if (page.length < PAGE) break
          start += PAGE
        }
        keep(cards)
        yield* writeSetting("catalog", Catalog, cards, "server")
      })
      if (!testnet && Option.isSome(apiKey)) {
        // A restart (every deploy) keeps a saved copy younger than COPY_EVERY_MS and copies again once it's due, so
        // deploys don't each read the whole catalog again.
        const savedAt = catalog.length > 0 ? yield* settingSavedAt("catalog") : undefined
        const now = yield* Clock.currentTimeMillis
        const dueIn = savedAt === undefined ? 0 : Math.max(0, savedAt + COPY_EVERY_MS - now)
        yield* Effect.sleep(dueIn).pipe(
          Effect.andThen(copyCatalog.pipe(
            Effect.tapCause((cause) => Effect.logWarning("copying Bitrefill's catalog failed", cause)),
            Effect.retry({ schedule: Schedule.spaced("10 minutes") }),
            Effect.repeat(Schedule.spaced("12 hours"))
          )),
          Effect.forkScoped
        )
      }

      /** Before the first copy, nothing is listed because the shop is still loading, not because nothing matched. */
      const notCopied = () =>
        new BitrefillUnavailable({
          message: Option.isNone(apiKey)
            ? "BITREFILL_API_KEY is not set"
            : "The shop is still loading its cards. Try again in a minute."
        })
      const listings = () =>
        Effect.suspend(() => catalog.length === 0 ? Effect.fail(notCopied()) : Effect.succeed(catalog.map((c) => c.id)))
      const listing = (id: string) =>
        Effect.suspend(() => {
          if (catalog.length === 0) return Effect.fail(notCopied())
          const card = byId.get(id)
          return Effect.succeed(card && summary(card))
        })

      /**
       * The copy's cards that `keeps`, and, when `q` is given, have a word starting with each word of it ("swig" finds
       * Swiggy; "amazon de" finds Amazon.de, not Prime Video): those whose brand starts with a word typed first.
       */
      const fromCopy = (q: string | undefined, keeps: (c: Listed) => boolean) =>
        Effect.suspend(() => {
          if (catalog.length === 0) return Effect.fail(notCopied())
          const typed = searchable(q ?? "")
          const words = typed.split(" ").filter(Boolean)
          const found = catalog.filter((c, i) => keeps(c) && words.every((w) => texts[i]!.includes(` ${w}`)))
          if (words.length === 0) return Effect.succeed(found)
          const first = (c: Listed) => words.some((w) => searchable(c.base_name ?? c.name).startsWith(w))
          return Effect.succeed([...found.filter(first), ...found.filter((c) => !first(c))])
        })

      const search = Effect.fn("Bitrefill.search")(function*(q: string) {
        // Nothing typed finds nothing.
        if (!q.trim()) return []
        // Testnet sells only Bitrefill's test cards, which its own search finds.
        if (testnet) {
          const products = yield* get("/products/search", Schema.Array(Product), { q, include_test_products: "true" })
          return products.filter((p) => p.id.startsWith("test-")).map(summary)
        }
        return (yield* fromCopy(q, () => true)).slice(0, SEARCH_LIMIT).map(summary)
      })

      const browse = Effect.fn("Bitrefill.browse")(function*(opts: BrowseOptions) {
        const q = opts.q?.trim()
        // Testnet sells only a handful of test cards: one search finds them all.
        if (testnet) return new CatalogPage({ items: yield* search(q || "test") })
        // A country shows the cards that work there (regionsFor); nothing else is assumed.
        const regions = opts.country ? regionsFor(opts.country) : undefined
        const cats = opts.category ? CATEGORY_MAP[opts.category] : undefined
        const cards = yield* fromCopy(
          q,
          (c) =>
            (!regions || regions.includes(c.country_code)) &&
            (!cats || (c.categories ?? []).some((x) => cats.includes(x)))
        )
        const start = Math.max(0, Math.floor(opts.start ?? 0)) || 0
        const next = start + BROWSE_PAGE
        return new CatalogPage({
          items: cards.slice(start, next).map(summary),
          ...(next < cards.length ? { next } : {})
        })
      })

      const popular = (country?: string, category?: Category) =>
        Effect.sync(() => pickPopular(brands, country, category).map(summary))

      // The last 60 seconds' lookups, oldest first: at most 27, so no 60 seconds ever hold more.
      // ponytail: in memory, one process (ADR-0006); a shared limiter if the server ever scales out.
      let sent: Array<{ readonly at: number; readonly unlisted: boolean }> = []
      const spendLookup = (limit: number, unlisted: boolean) =>
        Effect.flatMap(Clock.currentTimeMillis, (now) => {
          sent = sent.filter((s) => s.at > now - 60_000)
          if (sent.filter((s) => s.unlisted === unlisted).length >= (unlisted ? allowance().unlisted : limit)) {
            return Effect.fail(new BitrefillUnavailable({ message: unlisted ? UNKNOWN_BUSY : PRICES_BUSY }))
          }
          sent.push({ at: now, unlisted })
          return Effect.void
        })
      /** The last price Bitrefill gave for each card, and when: what a page shows when no newer one can be had. */
      const lastKnown = new Map<string, { readonly product: typeof McpProduct.Type; readonly at: number }>()
      /** When Bitrefill last said it doesn't have a card. */
      const missing = new Map<string, number>()
      // Re-added at the end, so the oldest entry goes first once there are too many.
      const remember = <V>(m: Map<string, V>, id: string, v: V) => {
        m.delete(id)
        m.set(id, v)
        if (m.size > 1_000) m.delete(m.keys().next().value!)
      }
      /** What a lookup's answer means for the card: its price remembered, or Bitrefill saying it hasn't got it. */
      const settle = (id: string) => (call: Effect.Effect<typeof McpProduct.Type, Rejected | BitrefillUnavailable>) =>
        call.pipe(
          Effect.mapError((e) => {
            const why = e._tag === "Rejected" ? e.reason : e.message
            // Bitrefill's own limit is a busy minute like ours: it says nothing about the card.
            if (why.startsWith("HTTP 429")) return new BitrefillUnavailable({ message: PRICES_BUSY })
            // A refusal of the whole request (an HTTP status) says nothing about the card.
            if (NO_SUCH_PRODUCT.test(why) && !why.startsWith("HTTP ")) {
              return new BitrefillUnavailable({ message: NO_SUCH_VOUCHER })
            }
            return e._tag === "Rejected" ? unavailable(e.reason) : e
          }),
          Effect.tapError((e) =>
            e.message === NO_SUCH_VOUCHER
              ? Effect.map(Clock.currentTimeMillis, (at) => remember(missing, id, at))
              : Effect.void
          ),
          Effect.tap((product) =>
            Effect.map(Clock.currentTimeMillis, (at) => {
              listed.add(id)
              remember(lastKnown, id, { product, at })
            })
          )
        )
      const askFor = (id: string, token?: string) =>
        mcp("get-product-details", { product_id: id, currency: "USD" }, McpProduct, token)
      /** On the shared allowance. */
      const lookup = (id: string, limit: number, unlisted = false) =>
        spendLookup(limit, unlisted).pipe(Effect.andThen(askFor(id)), settle(id))

      // On the visitor's own login. Visitors asking for the same card at once share one lookup, whoever's login it's on.
      const flights = new Map<string, Deferred.Deferred<typeof McpProduct.Type | undefined, BitrefillUnavailable>>()
      /**
       * The card looked up on the visitor's own login, or undefined when there's no visitor or they have no login to
       * spare (see Lookups.login): then the shared allowance answers. A login Bitrefill stops taking (401) is dropped.
       */
      const ownLookup = (
        id: string,
        purchase: boolean,
        waited = false
      ): Effect.Effect<typeof McpProduct.Type | undefined, BitrefillUnavailable> =>
        Effect.gen(function*() {
          const visitor = yield* CurrentVisitor
          if (!visitor) return undefined
          const flying = flights.get(id)
          if (flying) {
            // The visitor who asked first had no login to spare: this one tries their own, once.
            const found = yield* Deferred.await(flying)
            return found ?? (waited ? undefined : yield* ownLookup(id, purchase, true))
          }
          // Taken before the login is fetched, so a visitor asking meanwhile waits for this lookup.
          const done = Deferred.makeUnsafe<typeof McpProduct.Type | undefined, BitrefillUnavailable>()
          flights.set(id, done)
          return yield* Effect.gen(function*() {
            const token = yield* lookups.login(visitor, purchase)
            if (!token) {
              lookups.shared()
              return undefined
            }
            return yield* askFor(id, token).pipe(
              Effect.tapError((e) =>
                e._tag === "Rejected" && e.reason.startsWith("HTTP 401")
                  ? Effect.sync(() => lookups.drop(visitor))
                  : Effect.void
              ),
              settle(id)
            )
          }).pipe(Effect.onExit((exit) => {
            flights.delete(id)
            return Deferred.done(done, exit)
          }))
        })
      /** The visitor's own lookup; failing for any reason but a missing card, it leaves the card to the shared allowance. */
      const ownFirst = (id: string, purchase: boolean) =>
        ownLookup(id, purchase).pipe(
          Effect.catch((e) => e.message === NO_SUCH_VOUCHER ? Effect.fail(e) : Effect.succeed(undefined))
        )

      /**
       * Whether a listing knows the card: our catalog copy has it, or Bitrefill priced it since the server started. Before
       * the first copy, every card counts. Only a card newer than the copy and unpriced since the server started doesn't.
       */
      const isListed = (id: string) => logos.size === 0 || logos.has(id) || listed.has(id)
      /** A card's last price while it's under an hour old: one a page or quote could still show. */
      const recent = (id: string, now: number) => {
        const last = lastKnown.get(id)
        return last && now - last.at < LAST_PRICE_MS ? last : undefined
      }
      // Browsing's lookups, one at a time per card. A failure is kept 5 seconds, so a busy minute isn't asked again at once.
      // A card no listing knows that Bitrefill said it doesn't have answers 404 again for a while (NOT_FOUND_MS),
      // unasked, so a mistyped id reads "not found" even in a minute whose unknown-id lookups are used up. Not for a listed card: our
      // catalog copy leaves out cards (other categories, out of stock when copied, newer than the copy), so it can't
      // say a card is missing, and a listing that shows the card later lets it be asked again.
      // ponytail: an unknown id never asked about still answers busy once 3 others were asked in the last minute.
      const browseLookups = yield* Cache.makeWith(
        (id: string) =>
          Effect.flatMap(Clock.currentTimeMillis, (now) => {
            const unlisted = !isListed(id)
            const gone = missing.get(id)
            if (unlisted && gone !== undefined && now - gone < NOT_FOUND_MS) {
              return Effect.fail(new BitrefillUnavailable({ message: NO_SUCH_VOUCHER }))
            }
            const { browse, firstView } = allowance()
            return lookup(id, recent(id, now) ? browse - firstView : browse, unlisted)
          }),
        { capacity: 1_000, timeToLive: (exit) => Exit.isSuccess(exit) ? "1 minute" : "5 seconds" }
      )
      // A page or quote takes a price at most `maxAge` old; past that, a new one if a lookup is free, else (or when
      // Bitrefill doesn't answer) the last one we had while it's under an hour old.
      // ponytail: when more than 10 cards in view need a new price in one minute, the rest show their last one, and cards
      // never priced since the server started share what's left of browsing's 16 (at least 6); past that they answer
      // busy until the next minute. The key already uses most of Bitrefill's 30; a higher limit from Bitrefill would lift both.
      // A visitor's own login comes first (ownFirst), and doesn't need a card's listing: it's their own lookups to spend.
      const shownPrice = (id: string, maxAge: number) =>
        Effect.flatMap(Clock.currentTimeMillis, (now) => {
          const last = recent(id, now)
          if (last && now - last.at < maxAge) return Effect.succeed(last.product)
          const gone = missing.get(id)
          if (!isListed(id) && gone !== undefined && now - gone < NOT_FOUND_MS) {
            return Effect.fail(new BitrefillUnavailable({ message: NO_SUCH_VOUCHER }))
          }
          return ownFirst(id, false).pipe(
            Effect.flatMap((own) =>
              own ? Effect.succeed(own) : Cache.get(browseLookups, id).pipe(
                Effect.catch((e) =>
                  last && e.message !== NO_SUCH_VOUCHER ? Effect.succeed(last.product) : Effect.fail(e)
                )
              )
            )
          )
        })
      // A purchase takes a price at most a minute old, and otherwise looks it up on the whole budget: a browsing
      // failure kept for this card never blocks it. Pages and quotes show the price it found from then on.
      const purchasePrice = (id: string) =>
        Effect.flatMap(Clock.currentTimeMillis, (now) => {
          const last = lastKnown.get(id)
          if (last && now - last.at < FRESH_PRICE_MS) return Effect.succeed(last.product)
          return ownFirst(id, true).pipe(
            Effect.flatMap((own) => own ? Effect.succeed(own) : lookup(id, allowance().purchase))
          )
        })

      const voucher = Effect.fn("Bitrefill.voucher")(
        function*(id: string, options?: { readonly purchase?: boolean; readonly page?: boolean }) {
          // Refused before anything is spent, so junk ids can't use up the lookups.
          if (!PRODUCT_ID.test(id)) return yield* new BitrefillUnavailable({ message: NO_SUCH_VOUCHER })
          if (testnet && !isTest(id)) {
            return yield* new BitrefillUnavailable({
              message: "This is the testnet demo: only Bitrefill's test cards can be bought here."
            })
          }
          if (isTest(id)) {
            const p = yield* get(`/products/${encodeURIComponent(id)}`, Product)
            return new Voucher({
              id: p.id,
              name: p.name,
              countryCode: p.country_code,
              currency: p.currency,
              ...images(p),
              // Test products are free on Bitrefill; price them at their USD face value.
              packages: forSale((p.packages ?? []).flatMap((pkg) =>
                pkg.amount === undefined
                  ? []
                  : [{ value: pkg.value, priceMicroUsdc: Math.round(pkg.amount * 1_000_000) }]
              ))
            })
          }
          const p = yield* (options?.purchase
            ? purchasePrice(id)
            : shownPrice(id, options?.page ? PAGE_PRICE_MS : FRESH_PRICE_MS))
          if (isTestMerchant(p)) {
            return yield* new BitrefillUnavailable({ message: NO_SUCH_VOUCHER })
          }
          // Smallest first: Bitrefill lists most cards largest first.
          const all = p.packages.map((pkg) => ({
            value: pkg.package_value,
            priceMicroUsdc: usdToMicro(pkg.payment_price)
          })).sort((a, b) => a.priceMicroUsdc - b.priceMicroUsdc)
          return new Voucher({
            id: p.id,
            name: p.name,
            countryCode: p.country_code,
            currency: p.currency,
            ...logos.get(p.id),
            packages: forSale(all),
            tooSmall: tooSmall(all),
            ...about(p)
          })
        }
      )

      const createInvoice = (cards: ReadonlyArray<Card>) =>
        cards.every((c) => isTest(c.id))
          ? HttpClientRequest.post("/invoices").pipe(
            HttpClientRequest.bodyJsonUnsafe({
              products: cards.map((c) => ({ product_id: c.id, package_id: `${c.id}<&>${c.value}`, quantity: 1 })),
              payment_method: "balance",
              auto_pay: true
            }),
            rest.execute,
            Effect.flatMap(HttpClientResponse.schemaBodyJson(data(Invoice))),
            Effect.map((r) => r.data.id),
            // A 4xx (e.g. 403 not_available, 400 purchase_limit_reached) means no invoice was created.
            Effect.catch((e): Effect.Effect<never, Rejected | BitrefillUnavailable> =>
              httpStatus(e) >= 400 && httpStatus(e) < 500 ? refusal(e) : Effect.fail(unavailable(e))
            )
          )
          : mcp("buy-products", {
            cart_items: cards.map((c) => ({ product_id: c.id, package_value: c.value })),
            payment_method: "balance",
            balance_currency: "USD"
          }, McpPurchase).pipe(Effect.map((r) => r.response.invoice_id))

      // Bitrefill's own list of our invoices, which also counts any we didn't create. It's read at most every
      // 5 minutes, and again after each invoice we create; the 24-hour window is applied when it's used.
      const InvoiceTime = Schema.Struct({ created_time: Schema.String })
      const invoiceTimes = yield* Cache.makeWith(
        (_: "recent") =>
          get("/invoices", Schema.Array(InvoiceTime), { limit: "50" }).pipe(
            Effect.map((l) => l.map((i) => Date.parse(i.created_time)))
          ),
        { capacity: 1, timeToLive: (exit) => Exit.isSuccess(exit) ? "5 minutes" : "30 seconds" }
      )
      const invoiced = Cache.invalidate(invoiceTimes, "recent")
      // ponytail: in memory, one process. If Bitrefill refuses for its limit while our count says there's
      // room, the count is missing something: hold new orders for an hour rather than charge and refund each.
      let refusedUntil = 0
      // A guest has no account-wide limit: Bitrefill's limits are per Checkout Email (Purchases counts them).
      const orderLimit = (inFlight: number) =>
        guest ? Effect.succeed(undefined) : Cache.get(invoiceTimes, "recent").pipe(
          Effect.map((times): OrderRoom => {
            const room = orderRoom(times, inFlight, Date.now())
            return room.reopensAt === undefined && refusedUntil > Date.now()
              ? { ...room, reopensAt: refusedUntil }
              : room
          }),
          Effect.tapError((e) =>
            Effect.logWarning(`couldn't read Bitrefill's invoices for its order limit: ${e.message}`)
          ),
          Effect.orElseSucceed(() => undefined)
        )

      // A guest invoice is paid by us afterwards, so creating one moves no money: one we can't use (wrong coin,
      // a malformed address) is simply refused here and expires unpaid. On the customer's own account it's the
      // same invoice, without an email (the receipt goes to the account's); a 401 there means their login lapsed.
      // A guest's card is also sent to their Checkout Email as a Bitrefill gift, so the code reaches them outside Luckout too.
      const invoiceOrder = (cards: ReadonlyArray<Card>, buyer: Buyer) => {
        const items = cards.map((c) => ({ product_id: c.id, package_value: c.value }))
        const args = { payment_method: "usdc_solana", return_payment_link: false }
        return ("email" in buyer
          ? asCustomer(buyer.account, false, "buy-products", {
            ...args,
            cart_items: items.map((item) => ({
              ...item,
              gift: {
                recipient_email: buyer.email,
                recipient_name: buyer.email.split("@")[0]!.slice(0, 100),
                sender_name: "Luckout"
              }
            })),
            email: buyer.email
          }, GuestPurchase)
          : mcp("buy-products", { ...args, cart_items: items }, GuestPurchase, buyer.token)).pipe(
            Effect.flatMap(({ response: r }): Effect.Effect<Order, Rejected> => {
              const pay = r.payment_info
              if (pay.contractAddress !== SOLANA_USDC_MINT) {
                return Effect.fail(
                  new Rejected({ reason: `invoice ${r.invoice_id} wants ${pay.contractAddress}, not USDC on Solana` })
                )
              }
              if (!solanaAddress(pay.address)) {
                return Effect.fail(new Rejected({ reason: `invoice ${r.invoice_id} has a malformed address` }))
              }
              if (!Number.isSafeInteger(pay.altBasePrice) || pay.altBasePrice <= 0) {
                return Effect.fail(new Rejected({ reason: `invoice ${r.invoice_id} has no usable amount` }))
              }
              return Effect.succeed({
                _tag: "Invoiced",
                invoiceId: r.invoice_id,
                accessToken: r.invoice_access_token,
                payTo: pay.address,
                amount: pay.altBasePrice
              })
            })
          )
      }

      const order = Effect.fn("Bitrefill.order")(function*(cards: ReadonlyArray<Card>, buyer?: Buyer) {
        if (guest) {
          if (!buyer) return { _tag: "Refused", reason: "no Checkout Email" } as Order
          return yield* invoiceOrder(cards, buyer).pipe(
            // A 429 is Bitrefill's rate limit, not a verdict on the order: the tool never ran and no invoice exists,
            // so it's an unknown to try again (the reconciler does), never a refusal that refunds the customer.
            Effect.catchTag(
              "Rejected",
              (e): Effect.Effect<Order, BitrefillUnavailable> =>
                e.reason.startsWith("HTTP 429")
                  ? Effect.fail(
                    new BitrefillUnavailable({
                      message: `Bitrefill is rate limiting us; the order is tried again: ${e.reason}`
                    })
                  )
                  : Effect.succeed({ _tag: "Refused", reason: e.reason })
            )
          )
        }
        return yield* createInvoice(cards).pipe(
          Effect.map((invoiceId): Order => ({ _tag: "Ordered", invoiceId })),
          Effect.catchTag("Rejected", (e) => {
            const limit = ORDER_LIMIT.test(e.reason)
            if (limit) refusedUntil = Date.now() + 60 * 60 * 1000
            return Effect.succeed<Order>(
              !limit && NO_CREDIT.test(e.reason)
                ? { _tag: "NoCredit", reason: e.reason }
                : { _tag: "Refused", reason: e.reason }
            )
          }),
          Effect.ensuring(invoiced)
        )
      })

      /**
       * Where each card is, from the invoice's orders: delivered with its code, failed (the order or the whole invoice
       * ended without one), or still pending. Nothing settled at all is an unknown, tried again later.
       */
      const cardsIn = <
        O extends {
          readonly product?: { readonly id: string; readonly value?: unknown } | undefined
          readonly redemption_info?: Redemption | null | undefined
        }
      >(
        cards: ReadonlyArray<Card>,
        orders: ReadonlyArray<O>,
        failed: (o: O | undefined) => string | undefined,
        orderId: (o: O) => string
      ) =>
        matchOrders(cards, orders).map((o): CardDelivery => {
          if (o?.redemption_info) return { _tag: "Delivered", orderId: orderId(o), redemption: o.redemption_info }
          const why = failed(o)
          return why ? { _tag: "Failed", reason: why } : { _tag: "Pending" }
        })
      const settled = (
        cards: ReadonlyArray<Card>,
        orders: ReadonlyArray<
          {
            readonly product?: { readonly id: string; readonly value?: unknown } | undefined
            readonly redemption_info?: Redemption | null | undefined
            readonly status?: string
          }
        >,
        invoiceFailed: boolean
      ) =>
        invoiceFailed ||
        matchOrders(cards, orders).every((o) => !!o && (!!o.redemption_info || GUEST_FAILED.test(o.status ?? "")))

      // What an order's `refunded` says when it isn't false: never seen yet, so the first one is logged (not sensitive).
      let refundedShown = false
      const readGuest = (invoiceId: string, accessToken: string, account?: string) =>
        asCustomer(
          account,
          true,
          "get-invoice-by-id",
          { invoice_id: invoiceId, invoice_access_token: accessToken },
          GuestInvoice
        ).pipe(
          Effect.mapError((e) => e instanceof BitrefillUnavailable ? e : unavailable(e.reason)),
          retry,
          Effect.tap((i) => {
            const o = i.orders.find((o) => o.refunded !== undefined && o.refunded !== false)
            if (!o || refundedShown) return Effect.void
            refundedShown = true
            return Effect.logWarning(
              `Bitrefill's order "refunded" reads ${typeof o.refunded} ${
                JSON.stringify(o.refunded)
              } (order ${o.status}, invoice ${invoiceId})`
            )
          })
        )

      // A guest invoice is delivered once Bitrefill sees the Pay Wallet's payment, usually within a minute.
      const guestDelivery = (
        invoiceId: string,
        accessToken: string,
        cards: ReadonlyArray<Card>,
        account: string | undefined
      ) =>
        readGuest(invoiceId, accessToken, account).pipe(
          Effect.repeat({
            schedule: Schedule.spaced("5 seconds"),
            until: (i) => settled(cards, i.orders, GUEST_FAILED.test(i.invoice_status)),
            times: 12
          }),
          Effect.map((i) => ({
            cards: cardsIn(
              cards,
              i.orders,
              (o) =>
                GUEST_FAILED.test(i.invoice_status) || GUEST_FAILED.test(o?.status ?? "")
                  ? `invoice ${invoiceId} is ${i.invoice_status}, order ${o?.status ?? "missing"}`
                  : undefined,
              (o) => o.order_id
            ),
            invoice: factsOf(i)
          }))
        )

      const delivery = Effect.fn("Bitrefill.delivery")(
        function*(invoiceId: string, accessToken: string | undefined, cards: ReadonlyArray<Card>, account?: string) {
          if (accessToken !== undefined) return yield* guestDelivery(invoiceId, accessToken, cards, account)
          // Delivery normally takes well under a second; poll for up to ~1 minute.
          const invoice = yield* get(`/invoices/${invoiceId}`, Invoice).pipe(
            Effect.repeat({
              schedule: Schedule.spaced("1 second"),
              until: (i) => i.status !== "not_delivered",
              times: 60
            })
          )
          return {
            cards: cardsIn(
              cards,
              invoice.orders,
              () => invoice.status === "all_error" ? `invoice ${invoiceId} is all_error` : undefined,
              (o) => o.id
            )
          }
        }
      )
      const invoice = (invoiceId: string, accessToken: string) => Effect.map(readGuest(invoiceId, accessToken), factsOf)

      const logo = (id: string) => logos.get(id) ?? {}
      return Bitrefill.of({
        guest,
        search,
        browse,
        popular,
        logo,
        listings,
        listing,
        voucher,
        order,
        delivery,
        invoice,
        orderLimit
      })
    })
  ).pipe(Layer.provide(FetchHttpClient.layer))
}
