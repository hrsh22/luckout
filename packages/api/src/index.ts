import { Context, Schema } from "effect"
import {
  HttpApi,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiMiddleware,
  HttpApiSchema,
  HttpApiSecurity,
  OpenApi
} from "effect/http-api"

export * from "./amounts.ts"
export * from "./limits.ts"
export * from "./redemption.ts"

/** Whole micro-USDC (6 decimals), never floats (ADR-0004). */
export const MicroUsdc = Schema.Int

/**
 * What a Bitrefill product id looks like; anything else is no card, refused before spending a lookup and a 404 on the
 * site. Some carry an underscore where the brand's name has an apostrophe or a dot (papa-john_s-usa, battle_net-usa),
 * and a few capitals (eMAG-bulgaria, Uber-Eats-Cash-Gift-Card).
 */
export const PRODUCT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/

export class VoucherSummary extends Schema.Class<VoucherSummary>("VoucherSummary")({
  id: Schema.String,
  name: Schema.String,
  /** ISO 3166-1 alpha-2, or "XI" for a card that works worldwide. A card only works in its own country. */
  countryCode: Schema.String,
  countryName: Schema.optional(Schema.String),
  currency: Schema.String,
  /** Bitrefill image path and its brand colour, for the product logo. */
  image: Schema.optional(Schema.String),
  background: Schema.optional(Schema.String),
  /** The smallest and largest Face Value Bitrefill sells, in `currency`, from our catalog copy (refreshed twice a day). */
  faceValues: Schema.optional(Schema.Struct({ min: Schema.Number, max: Schema.Number }))
}) {}

export class VoucherPackage extends Schema.Class<VoucherPackage>("VoucherPackage")({
  /** Bitrefill package value, e.g. "500" or "Dinner for One". */
  value: Schema.String,
  /** Current Bitrefill USD price: the Reference Price. */
  priceMicroUsdc: MicroUsdc
}) {}

export class Voucher extends Schema.Class<Voucher>("Voucher")({
  ...VoucherSummary.fields,
  packages: Schema.Array(VoucherPackage),
  /** Amounts Bitrefill sells that Luckout can't: under the 0.5 USDC minimum purchase. */
  tooSmall: Schema.optional(Schema.Array(VoucherPackage)),
  /** Bitrefill's one-line pitch for the card. */
  subtitle: Schema.optional(Schema.String),
  /**
   * Bitrefill's steps to redeem the card, and its terms (validity, refunds, where it works), as lines:
   * "# " a title, "1. " a step, "- " an item (two spaces more per nested list), anything else a paragraph.
   */
  howToRedeem: Schema.optional(Schema.String),
  terms: Schema.optional(Schema.String),
  /** Bitrefill's customer rating: out of 5, from `count` ratings. */
  rating: Schema.optional(Schema.Struct({ value: Schema.Number, count: Schema.Int })),
  /** ISO date: the use-by date on the last of these delivered through Luckout in the last 60 days. Cards come in batches, so the next is usually the same. */
  useBy: Schema.optional(Schema.String)
}) {}

/** One page of the catalog. `next` is the `start` of the following page; absent on the last. */
export class CatalogPage extends Schema.Class<CatalogPage>("CatalogPage")({
  items: Schema.Array(VoucherSummary),
  next: Schema.optional(Schema.Number),
  /** The country the page is for, when there is one: the one asked for, or the visitor's own (`near`). */
  country: Schema.optional(Schema.String)
}) {}

/** Popular cards, most wanted first. `country` is the one they were picked for: the one asked for, or the visitor's own. */
export class PopularCards extends Schema.Class<PopularCards>("PopularCards")({
  country: Schema.optional(Schema.String),
  items: Schema.Array(VoucherSummary)
}) {}

/** The shop's categories, each a set of Bitrefill's own. */
export const CATEGORIES = ["shopping", "food", "games", "entertainment", "travel"] as const
export type Category = typeof CATEGORIES[number]

export class BitrefillUnavailable extends Schema.TaggedError<BitrefillUnavailable>()(
  "BitrefillUnavailable",
  { message: Schema.String },
  { httpApiStatus: 503 }
) {}

/** Normal is a Standard Purchase; `{ lucky: n }` is a Lucky Buy on Game Version n. */
export const Mode = Schema.Union([Schema.Literal("normal"), Schema.Struct({ lucky: Schema.Int })])
export type Mode = typeof Mode.Type

// ---------- auth ----------

/** The signed-in account (their Privy Solana wallet), provided to authenticated endpoints. */
export class CurrentAccount extends Context.Service<CurrentAccount, { readonly accountId: string }>()(
  "luckout/CurrentAccount"
) {}

export class Unauthorized extends Schema.TaggedError<Unauthorized>()(
  "Unauthorized",
  { message: Schema.String },
  { httpApiStatus: 401 }
) {}

/**
 * The session token travels only in this cookie, set by the server as HttpOnly, so no script on the page can
 * read it. The API is on a subdomain of the Web App's own domain (api.luckout.wtf next to www.luckout.wtf),
 * which makes the cookie first-party. `__Host-`: browsers take it only Secure, for path /, and for the API's own
 * host, so no sibling site (a page on www., staging.) can set one for the API in its place. Chrome takes it over
 * http://localhost too, as it does any Secure cookie.
 */
export const sessionCookie = HttpApiSecurity.apiKey({ key: "__Host-luckout_session", in: "cookie" })

export class Authorization
  extends HttpApiMiddleware.Service<Authorization, { provides: CurrentAccount; requires: never }>()(
    "luckout/Authorization",
    { security: { cookie: sessionCookie }, error: Unauthorized }
  )
{}

/** Who signed in, and until when. The token itself is only ever in the `sessionCookie`. */
export class Session extends Schema.Class<Session>("Session")({
  accountId: Schema.String,
  expiresAt: Schema.Number
}) {}

// ---------- purchases ----------

export class Quote extends Schema.Class<Quote>("Quote")({
  mode: Mode,
  referencePrice: MicroUsdc,
  /** The part of the price the Game Version applies to (0 for Normal). */
  luckyAmount: MicroUsdc,
  maxPrice: MicroUsdc,
  /**
   * A Lucky card quoted at Normal because its checkout's Lucky cards play less than the smallest Lucky Checkout
   * together (ADR-0015): bought like this, it's bought at the normal price.
   */
  belowMin: Schema.optional(Schema.Literal(true))
}) {}

/** One Draw, enough to recompute it in the browser (ADR-0005). */
export class Draw extends Schema.Class<Draw>("Draw")({
  gameVersion: Schema.Int,
  seed: Schema.String,
  random: Schema.String,
  roll: Schema.Int,
  finalBps: Schema.Int,
  finalPrice: MicroUsdc,
  cashback: MicroUsdc,
  /** Its Draw Proof: the transaction that finished it, its Checkout's address and the card's place in it (drawProofPath). */
  proof: Schema.optional(Schema.Struct({ tx: Schema.String, checkout: Schema.String, card: Schema.Int }))
}) {}

/**
 * A Draw Proof page's path. One transaction may finish several Checkouts' Draws, each numbering its cards from 0, so a
 * card is named by its Checkout and its place in it.
 */
export const drawProofPath = (tx: string, checkout: string, card: number) =>
  `/draw/${tx}?checkout=${checkout}&card=${card}`

/** "waiting": we're topping up our Bitrefill credit for this card; the customer isn't charged until it's ordered. */
export const PurchaseStatus = Schema.Literals(["pending", "waiting", "delivered", "failed", "rejected"])

export class Purchase extends Schema.Class<Purchase>("Purchase")({
  id: Schema.String,
  /** The checkout it was bought in: the cards confirmed together (ADR-0013). */
  checkoutId: Schema.optional(Schema.String),
  voucherId: Schema.String,
  voucherName: Schema.String,
  /** The card's logo and brand colour, when we know them. */
  image: Schema.optional(Schema.String),
  background: Schema.optional(Schema.String),
  value: Schema.String,
  /** The currency `value` is in (the card's own, e.g. INR); missing on purchases made before it was kept. */
  currency: Schema.optional(Schema.String),
  status: PurchaseStatus,
  /** Why it was rejected or failed, in plain words. */
  error: Schema.optional(Schema.String),
  mode: Schema.optional(Mode),
  referencePrice: MicroUsdc,
  maxPrice: Schema.optional(MicroUsdc),
  luckyAmount: Schema.optional(MicroUsdc),
  draw: Schema.optional(Draw),
  /** Redemption Data, only ever sent to its owner. */
  redemption: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  admitTx: Schema.optional(Schema.String),
  /** The settlement that confirmed or failed it: for a failed card with a `refund`, its onchain record of what's owed. */
  settleTx: Schema.optional(Schema.String),
  /**
   * A failed card's refund that had been advanced to pay Bitrefill (ADR-0016), so it comes back from our Pay Wallet rather
   * than the program's Vault: that part, and once it's in the Balance, when and by which transaction.
   */
  refund: Schema.optional(
    Schema.Struct({ amount: MicroUsdc, paidAt: Schema.optional(Schema.String), paidTx: Schema.optional(Schema.String) })
  ),
  /** The purchase's id in the contract, once admitted: what reclaim and retry_draw take. */
  contractPurchaseId: Schema.optional(Schema.Int),
  createdAt: Schema.String,
  /** When it last moved on a step (ISO): delivered, failed, its Draw or refund recorded. Marking it used doesn't count. */
  updatedAt: Schema.optional(Schema.String),
  /** When the customer marked this delivered card used (ISO); absent while unused. Only their own note. */
  usedAt: Schema.optional(Schema.String)
}) {}

/** One page of a customer's purchases, newest first. `next` is the `before` of the following page; absent on the last. */
export class PurchasePage extends Schema.Class<PurchasePage>("PurchasePage")({
  items: Schema.Array(Purchase),
  next: Schema.optional(Schema.String)
}) {}

/**
 * One change to the Balance (the Wallet's Activity), at `at`. A card charged to it: one that fails comes back to it, in
 * full or in part later (`purchase.refund`), on the same item. A Lucky card's Draw paying cashback into it. USDC from the
 * Deposit Address moved in, or a withdrawal to `to`, of which `fee` opened that address's USDC account (`id`: the
 * transaction).
 */
export const Activity = Schema.Union([
  Schema.Struct({ kind: Schema.Literals(["card", "cashback"]), at: Schema.String, purchase: Purchase }),
  Schema.Struct({ kind: Schema.Literal("deposit"), at: Schema.String, id: Schema.String, amount: MicroUsdc }),
  Schema.Struct({
    kind: Schema.Literal("withdrawal"),
    at: Schema.String,
    id: Schema.String,
    amount: MicroUsdc,
    fee: MicroUsdc,
    to: Schema.optional(Schema.String)
  })
])
export type Activity = typeof Activity.Type

/** Where the Activity is seen: the Wallet (money in) or Purchases (cards). Each has its own "new" dot. */
export const SeenPart = Schema.Literals(["wallet", "purchases"])
export type SeenPart = typeof SeenPart.Type

/**
 * One page of the Activity, newest first. `seenAt`: until when the customer has seen it in the Wallet; `purchasesSeenAt`:
 * in Purchases; `asOf`: when this was read.
 */
export class ActivityPage extends Schema.Class<ActivityPage>("ActivityPage")({
  items: Schema.Array(Activity),
  /** The `before` of the following page; absent on the last. */
  next: Schema.optional(Schema.String),
  seenAt: Schema.optional(Schema.String),
  purchasesSeenAt: Schema.optional(Schema.String),
  asOf: Schema.String
}) {}

export class NewPurchase extends Schema.Class<NewPurchase>("NewPurchase")({
  voucherId: Schema.String,
  value: Schema.String,
  /** Omit to use the customer's Default Mode. */
  mode: Schema.optional(Mode),
  /** The most the customer agreed to pay (the quote they saw). The contract refuses to debit more. */
  maxPrice: MicroUsdc,
  /** A Lucky Buy's Lucky Amount in the quote they saw: the purchase plays exactly that, or is refused. */
  luckyAmount: Schema.optional(MicroUsdc),
  /** Client-generated; retrying with the same key never buys twice. */
  idempotencyKey: Schema.String.check(Schema.isMinLength(8), Schema.isMaxLength(64))
}) {}

/** The most cards one Cart holds: Bitrefill's own cart size, and a guest email's cards a day (GUEST_LIMITS.orders). */
export const MAX_CART = 15

/** Several cards confirmed at once. Each is its own purchase, with its own key, Draw and refund. */
export class NewCart extends Schema.Class<NewCart>("NewCart")({
  items: Schema.Array(NewPurchase).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_CART))
}) {}

/** The cards of a Cart to price: each card's voucher, amount and mode. */
export class CartQuoteRequest extends Schema.Class<CartQuoteRequest>("CartQuoteRequest")({
  items: Schema.Array(Schema.Struct({ voucherId: Schema.String, value: Schema.String, mode: Mode })).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(MAX_CART)
  )
}) {}

export class PurchaseInvalid extends Schema.TaggedError<PurchaseInvalid>()(
  "PurchaseInvalid",
  { message: Schema.String },
  { httpApiStatus: 400 }
) {}

export class NotFound extends Schema.TaggedError<NotFound>()("NotFound", {}, { httpApiStatus: 404 }) {}

/**
 * Whether new purchases can start: "stopped" by an admin on the server, "paused" in the contract by the owner,
 * or "limit": Bitrefill's orders for the last 24 hours are used up until `reopensAt` (ms).
 */
export class ShopStatus extends Schema.Class<ShopStatus>("ShopStatus")({
  open: Schema.Boolean,
  reason: Schema.optional(Schema.Literals(["stopped", "paused", "limit"])),
  reopensAt: Schema.optional(Schema.Number)
}) {}

/**
 * The latest check that the Telegram Agent's model runs inside NEAR AI Cloud's attested TEE, and how
 * many of its replies were verified against it since the server started.
 */
export class AgentAttestation extends Schema.Class<AgentAttestation>("AgentAttestation")({
  model: Schema.String,
  ok: Schema.Boolean,
  checkedAt: Schema.Number,
  nonce: Schema.String,
  modelKeys: Schema.Array(Schema.String),
  gatewayKey: Schema.String,
  checks: Schema.Array(Schema.Struct({ name: Schema.String, ok: Schema.Boolean })),
  replies: Schema.Struct({ verified: Schema.Number, refused: Schema.Number })
}) {}

/** A Game Version's table: its premium, and every Final Price on the Lucky Amount with its chance (basis points). */
const GameVersionTable = Schema.Struct({
  name: Schema.String,
  premiumBps: Schema.Int,
  outcomes: Schema.Array(Schema.Struct({ finalBps: Schema.Int, chanceBps: Schema.Int }))
})

/** The program's public state, for pages anyone can open (ADR-0015). Read on the server and kept about 30 seconds. */
export class ProgramInfo extends Schema.Class<ProgramInfo>("ProgramInfo")({
  cluster: Schema.Literals(["localnet", "devnet", "mainnet"]),
  programId: Schema.String,
  usdcMint: Schema.String,
  /** The Game Versions, by number. */
  versions: Schema.Array(GameVersionTable),
  reserve: Schema.Struct({
    free: MicroUsdc,
    /** Held for Lucky Buys in progress, until their Draws run. */
    locked: MicroUsdc,
    /** The most Cashback one card can pay now: the lower of the Cashback Cap's limits. */
    maxCashback: MicroUsdc,
    /** The owner's Cashback Cap: a fixed amount (null is off) and a share of Free Reserve (basis points). */
    cashbackCap: Schema.Struct({ fixed: Schema.NullOr(MicroUsdc), reserveBps: Schema.Int })
  }),
  /** A Checkout with Lucky cards plays at least this much Lucky Amount. */
  minLuckyCheckout: MicroUsdc,
  /** For the Live Average: settled Lucky Buys, their Lucky Amounts, and what was paid for them. */
  stats: Schema.Struct({ luckySettled: Schema.Int, luckyAmountTotal: MicroUsdc, luckyPaidTotal: MicroUsdc })
}) {}

export class ChainUnavailable extends Schema.TaggedError<ChainUnavailable>()(
  "ChainUnavailable",
  { message: Schema.String },
  { httpApiStatus: 503 }
) {}

/**
 * One card's Draw, as the program recorded it with `emit_cpi!` (ADR-0017), and what it takes to check it: its request to
 * MagicBlock, MagicBlock's answer, and the Game Version's table. Bytes are hex; addresses and signatures base58.
 */
export const CardDrawProof = Schema.Struct({
  checkout: Schema.String,
  customer: Schema.String,
  /** The card's place in its Checkout, from 0. */
  card: Schema.Int,
  /** Which of the Checkout's randomness requests it read: 0 at settle, one more for each request made again. */
  round: Schema.Int,
  /** Our seed for the request, from the Checkout and round, which MagicBlock mixed into the VRF input. */
  seed: Schema.String,
  /** MagicBlock's value, as its program handed it to ours: sha256 of the VRF output. */
  randomness: Schema.String,
  random: Schema.String,
  roll: Schema.Int,
  gameVersion: Schema.Int,
  referencePrice: MicroUsdc,
  luckyAmount: MicroUsdc,
  maxPrice: MicroUsdc,
  finalBps: Schema.Int,
  finalPrice: MicroUsdc,
  cashback: MicroUsdc,
  request: Schema.Struct({
    /** The account MagicBlock's answer was stored in, until the Draw finished. */
    address: Schema.String,
    /** The VRF input: MagicBlock's id for the request, which our program read from MagicBlock's queue when it asked. */
    input: Schema.String,
    /** The transaction that asked: the settle that confirmed delivery, or a later request_again. */
    requestedBy: Schema.optional(Schema.String),
    /** MagicBlock's transaction that answered: its VRF program checked the proof there, then handed ours the value. */
    answer: Schema.optional(Schema.Struct({
      signature: Schema.String,
      /** The oracle that answered. */
      oracle: Schema.String,
      /** The VRF input it answered, and its output for it. */
      input: Schema.String,
      output: Schema.String,
      /** The proof that the output is the oracle key's VRF of the input (RFC 9381, Ristretto). */
      proof: Schema.Struct({ commitmentBase: Schema.String, commitmentHash: Schema.String, scalar: Schema.String })
    }))
  }),
  version: GameVersionTable
})
export type CardDrawProof = typeof CardDrawProof.Type

/** The Draws one `finish_draw` transaction recorded: a Draw Proof page's data (ADR-0005). Never changes once landed. */
export class DrawProof extends Schema.Class<DrawProof>("DrawProof")({
  cluster: Schema.Literals(["localnet", "devnet", "mainnet"]),
  programId: Schema.String,
  signature: Schema.String,
  /** When it landed (Unix seconds), if the chain says. */
  time: Schema.optional(Schema.Int),
  draws: Schema.Array(CardDrawProof)
}) {}

export class SystemApi extends HttpApiGroup.make("system", { topLevel: true }).add(
  HttpApiEndpoint.get("health", "/health", { success: HttpApiSchema.NoContent }),
  HttpApiEndpoint.get("status", "/status", { success: ShopStatus }),
  HttpApiEndpoint.get("program", "/program", { success: ProgramInfo, error: ChainUnavailable }),
  /** NotFound for anything that isn't a landed transaction with a Draw (of that Checkout and card, if named). */
  HttpApiEndpoint.get("drawProof", "/draws/:signature", {
    params: { signature: Schema.String },
    query: { checkout: Schema.optional(Schema.String), card: Schema.optional(Schema.NumberFromString) },
    success: DrawProof,
    error: [NotFound, ChainUnavailable]
  }),
  /** NotFound while the Agent is off (no bot or NEAR AI key) or before its first check. */
  HttpApiEndpoint.get("attestation", "/attestation", { success: AgentAttestation, error: NotFound })
) {}

export class CatalogApi extends HttpApiGroup.make("catalog").add(
  HttpApiEndpoint.get("search", "/catalog", {
    query: { q: Schema.String },
    success: Schema.Array(VoucherSummary),
    error: BitrefillUnavailable
  }),
  /**
   * The whole catalog, a page at a time, filtered only by what the customer chose: a search, a
   * country (its own cards plus worldwide ones), a category. Nothing chosen lists everything. `near`, with no
   * country, is for the visitor's own when Cloudflare knows it, so the shop's first page needs no second ask.
   */
  HttpApiEndpoint.get("browse", "/browse", {
    query: {
      q: Schema.optional(Schema.String.check(Schema.isMaxLength(100))),
      country: Schema.optional(Schema.String.check(Schema.isPattern(/^[A-Z]{2}$/))),
      near: Schema.optional(Schema.Literal("1")),
      category: Schema.optional(Schema.Literals(CATEGORIES)),
      start: Schema.optional(Schema.NumberFromString)
    },
    success: CatalogPage,
    error: BitrefillUnavailable
  }),
  /** Popular cards for a country; with none given, for the visitor's own country when Cloudflare knows it. */
  HttpApiEndpoint.get("popular", "/popular", {
    query: {
      country: Schema.optional(Schema.String.check(Schema.isPattern(/^[A-Z]{2}$/))),
      category: Schema.optional(Schema.Literals(CATEGORIES))
    },
    success: PopularCards
  }),
  /** Every card our catalog copy lists, by id: what the sitemap names. BitrefillUnavailable before the first copy. */
  HttpApiEndpoint.get("listings", "/listings", {
    success: Schema.Array(Schema.String),
    error: BitrefillUnavailable
  }),
  /**
   * A card as our catalog copy lists it, asking Bitrefill nothing: its page's title and search result, before its prices
   * load. NotFound when the copy hasn't got it, which a card newer than the copy, or out of stock when it was copied,
   * may still be (its page loads it from `voucher`); BitrefillUnavailable before the first copy.
   */
  HttpApiEndpoint.get("listing", "/listings/:id", {
    params: { id: Schema.String },
    success: VoucherSummary,
    error: [NotFound, BitrefillUnavailable]
  }),
  /** NotFound for a card Bitrefill doesn't sell; BitrefillUnavailable when its price can't be had right now. */
  HttpApiEndpoint.get("voucher", "/catalog/:id", {
    params: { id: Schema.String },
    success: Voucher,
    error: [BitrefillUnavailable, NotFound]
  }),
  /** The contract's quote for one package; `game` omitted means Normal. */
  HttpApiEndpoint.get("quote", "/quote", {
    query: { voucherId: Schema.String, value: Schema.String, game: Schema.optional(Schema.NumberFromString) },
    success: Quote,
    error: [BitrefillUnavailable, PurchaseInvalid]
  }),
  /**
   * A Cart's terms, card by card, as the contract would admit it now (ADR-0013): each Lucky card priced on the reserve
   * the cards before it left. A Lucky card the reserve can't cover at all comes back Normal.
   */
  HttpApiEndpoint.post("quoteCart", "/quote/cart", {
    payload: CartQuoteRequest,
    success: Schema.Array(Quote),
    error: [BitrefillUnavailable, PurchaseInvalid]
  })
) {}

/** Privy's tokens after a sign-in (ADR-0015): the access token says who, the identity token what they linked. */
export class PrivySignIn extends Schema.Class<PrivySignIn>("PrivySignIn")({
  accessToken: Schema.String.check(Schema.isMaxLength(8192)),
  identityToken: Schema.String.check(Schema.isMaxLength(16384))
}) {}

export class AuthApi extends HttpApiGroup.make("auth").add(
  HttpApiEndpoint.post("privy", "/auth/privy", { payload: PrivySignIn, success: Session, error: Unauthorized })
) {}

/** Ends the session the request came with, or every session of the signed-in account, on every device (a lost phone, a shared computer). */
export class SessionApi extends HttpApiGroup.make("session").add(
  HttpApiEndpoint.post("signOut", "/session/sign-out", { success: HttpApiSchema.NoContent }),
  HttpApiEndpoint.post("signOutEverywhere", "/session/sign-out-everywhere", { success: HttpApiSchema.NoContent })
).middleware(Authorization) {}

/**
 * The email Bitrefill gets with each of the customer's cards (the Checkout Email, ADR-0012). `needed`: buying
 * a card needs one here (guest checkout, not connected); `email` is unset until they give one. `bitrefill`:
 * they've connected their own Bitrefill account, whose limits their cards are then bought under; missing
 * where connecting isn't offered.
 */
export class CheckoutEmail extends Schema.Class<CheckoutEmail>("CheckoutEmail")({
  needed: Schema.Boolean,
  email: Schema.optional(Schema.String),
  bitrefill: Schema.optional(Schema.Boolean),
  /**
   * What this account's cards with this email have used of a guest's limits (GUEST_LIMITS) through Luckout: cards in
   * the last 24 hours, and micro-USDC in the last 24 hours and 30 days. Only with an email that orders need. The
   * server counts every account's cards with the email when it checks a purchase.
   */
  used: Schema.optional(Schema.Struct({ orders: Schema.Int, day: MicroUsdc, month: MicroUsdc }))
}) {}

export class PurchasesApi extends HttpApiGroup.make("purchases").add(
  HttpApiEndpoint.post("create", "/purchases", {
    payload: NewPurchase,
    success: Purchase,
    error: [BitrefillUnavailable, PurchaseInvalid]
  }),
  /** Buys every card in a Cart, or none: the purchases come back in the Cart's order and run on their own. */
  HttpApiEndpoint.post("createCart", "/purchases/cart", {
    payload: NewCart,
    success: Schema.Array(Purchase),
    error: [BitrefillUnavailable, PurchaseInvalid]
  }),
  /** Newest first, a page at a time. `before` is the `next` of the page before: the id of its last purchase. */
  HttpApiEndpoint.get("list", "/purchases", {
    query: {
      before: Schema.optional(
        Schema.String.check(Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i))
      )
    },
    success: PurchasePage
  }),
  HttpApiEndpoint.get("get", "/purchases/:id", { params: { id: Schema.String }, success: Purchase, error: NotFound }),
  /** The Balance's Activity, newest first, a page at a time. `before` is the `next` of the page before. */
  HttpApiEndpoint.get("activity", "/activity", {
    query: {
      before: Schema.optional(
        Schema.String.check(Schema.isPattern(/^(card|cashback|deposit|withdrawal):[0-9A-Za-z-]{1,100}$/))
      )
    },
    success: ActivityPage
  }),
  /** The customer has seen their Activity up to `at`, the `asOf` of the page they were shown: in the Wallet, or in Purchases. */
  HttpApiEndpoint.post("activitySeen", "/activity/seen", {
    payload: Schema.Struct({
      at: Schema.String.check(Schema.isPattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/)),
      part: Schema.optional(SeenPart)
    }),
    success: HttpApiSchema.NoContent
  }),
  /** Cancels a purchase still waiting for credit; nothing was charged. */
  HttpApiEndpoint.post("cancel", "/purchases/:id/cancel", {
    params: { id: Schema.String },
    success: Purchase,
    error: [NotFound, PurchaseInvalid]
  }),
  /**
   * Marks the customer's own delivered card used, or unused again. Their own note: it changes nothing about money, the
   * Draw, Cashback or Reclaim. Marking it used again keeps when it was first marked.
   */
  HttpApiEndpoint.put("setUsed", "/purchases/:id/used", {
    params: { id: Schema.String },
    payload: Schema.Struct({ used: Schema.Boolean }),
    success: Purchase,
    error: [NotFound, PurchaseInvalid]
  }),
  HttpApiEndpoint.get("checkoutEmail", "/checkout-email", { success: CheckoutEmail }),
  HttpApiEndpoint.put("setCheckoutEmail", "/checkout-email", {
    payload: Schema.Struct({ email: Schema.String }),
    success: CheckoutEmail,
    error: PurchaseInvalid
  }),
  /** Where the customer logs in to their own Bitrefill account; Bitrefill sends them back through /bitrefill/callback to the Wallet page. */
  HttpApiEndpoint.post("connectBitrefill", "/bitrefill/connect", {
    success: Schema.Struct({ url: Schema.String }),
    error: PurchaseInvalid
  }),
  /** Back from Bitrefill: the Wallet page hands over the code, which is exchanged only for the account that started connecting. */
  HttpApiEndpoint.post("finishBitrefill", "/bitrefill/finish", {
    payload: Schema.Struct({ code: Schema.String, state: Schema.String }),
    success: CheckoutEmail,
    error: PurchaseInvalid
  }),
  /** Revokes and forgets their Bitrefill login: their cards go back to guest checkout with the Checkout Email. */
  HttpApiEndpoint.post("disconnectBitrefill", "/bitrefill/disconnect", { success: CheckoutEmail })
).middleware(Authorization) {}

/**
 * The customer's Telegram link (ADR-0015): made by signing in with Telegram in Privy, which the server reads at sign-in.
 * Unlinking here stops the bot buying for them at once; unlinking in Privy too keeps the next sign-in from linking it again.
 */
export class TelegramApi extends HttpApiGroup.make("telegram").add(
  HttpApiEndpoint.get("status", "/telegram", {
    success: Schema.Struct({
      linked: Schema.Boolean,
      telegramName: Schema.optional(Schema.String),
      botUrl: Schema.optional(Schema.String)
    })
  }),
  HttpApiEndpoint.post("unlink", "/telegram/unlink", { success: HttpApiSchema.NoContent })
).middleware(Authorization) {}

// ---------- top-ups (ADR-0015): 1Click from other chains, swaps from the customer's own wallet ----------

export class TopUpAsset extends Schema.Class<TopUpAsset>("TopUpAsset")({
  assetId: Schema.String,
  symbol: Schema.String,
  chain: Schema.String,
  /** The token's contract on an EVM chain (its mint on Solana), so the wallet can send it; absent for the chain's own coin. */
  contract: Schema.optional(Schema.String),
  decimals: Schema.optional(Schema.Number),
  /** 1Click's price in USD (Jupiter's for a swapped token), for showing what a wallet's holding is worth. */
  price: Schema.optional(Schema.Number),
  /**
   * Swapped from the customer's own wallet (their Deposit Address) by a transaction they sign (TopUpApi.swap): sent
   * there as it is, never to a 1Click address.
   */
  swap: Schema.optional(Schema.Boolean)
}) {}

export class TopUpQuote extends Schema.Class<TopUpQuote>("TopUpQuote")({
  /** Send `amountIn` of `symbol` on `chain` here (empty for a price check). */
  depositAddress: Schema.String,
  depositMemo: Schema.optional(Schema.String),
  amountIn: Schema.String,
  amountInFormatted: Schema.String,
  /** The least that is swapped (base units): anything above it is, the extra included; less goes back to `refundTo`. */
  minAmountIn: Schema.optional(Schema.String),
  symbol: Schema.String,
  chain: Schema.String,
  /** USDC (micro) that `amountIn` delivers to the customer's Deposit Address, which moves it into their Balance. */
  usdcOut: MicroUsdc,
  timeEstimateSeconds: Schema.Number,
  deadline: Schema.String,
  /** Where 1Click sends back what it can't swap, on `chain`. */
  refundTo: Schema.String
}) {}

/** A swap of a token in the customer's wallet into their Balance, for them to sign and send to /transactions/submit. */
export class SwapTx extends Schema.Class<SwapTx>("SwapTx")({
  transaction: Schema.String,
  token: Schema.String,
  /** Exactly what it swaps (base units of the token). */
  spend: Schema.String,
  /** USDC (micro) the route gives, and the least it may, or nothing happens. */
  usdcOut: MicroUsdc,
  minUsdcOut: MicroUsdc
}) {}

export class TopUpStatus extends Schema.Class<TopUpStatus>("TopUpStatus")({ status: Schema.String }) {}

/**
 * Where a Top-Up is, in the customer's words: their money is never out of sight. awaiting-transfer: we're waiting for
 * them to send. incomplete: 1Click got less than the quote's minimum and waits for the rest until the deadline, then
 * sends it back. swapping: 1Click has it and is converting it. done: delivered to their Deposit Address, from where it
 * moves into their Balance. refunded: 1Click sent it back to the refund address.
 */
export const TransferPhase = Schema.Literals(["awaiting-transfer", "incomplete", "swapping", "done", "refunded"])
export type TransferPhase = typeof TransferPhase.Type

/** One of the customer's 1Click Top-Ups. */
export class Transfer extends Schema.Class<Transfer>("Transfer")({
  depositAddress: Schema.String,
  depositMemo: Schema.optional(Schema.String),
  /** USDC (micro) it delivers. */
  usdc: MicroUsdc,
  /** The token and chain it comes from. */
  symbol: Schema.String,
  chain: Schema.String,
  /** What the customer sends, formatted. */
  amountIn: Schema.optional(Schema.String),
  /** What 1Click has received so far, formatted (a Top-Up short of its minimum). */
  deposited: Schema.optional(Schema.String),
  /** The customer's own transfer to the deposit address, when the app sent it. */
  depositTx: Schema.optional(Schema.String),
  phase: TransferPhase,
  /** Taking longer than usual: safe, but say so. */
  late: Schema.Boolean,
  createdAt: Schema.String,
  /** Until when 1Click takes the deposit (a Top-Up awaiting the customer's transfer). */
  deadline: Schema.optional(Schema.String),
  timeEstimateSeconds: Schema.optional(Schema.Number),
  /** The delivery to the Deposit Address, on Solana. */
  deliveredTx: Schema.optional(Schema.String),
  /** What 1Click sent back, formatted, where, and why. */
  refunded: Schema.optional(Schema.String),
  refundTo: Schema.optional(Schema.String),
  detail: Schema.optional(Schema.String),
  /** NEAR Intents explorer page for this swap. */
  explorer: Schema.String
}) {}

export class TopUpUnavailable extends Schema.TaggedError<TopUpUnavailable>()(
  "TopUpUnavailable",
  { message: Schema.String },
  { httpApiStatus: 400 }
) {}

export class TopUpApi extends HttpApiGroup.make("topup").add(
  HttpApiEndpoint.get("assets", "/topup/assets", { success: Schema.Array(TopUpAsset), error: TopUpUnavailable }),
  /** `dry`: a price check only, with no deposit address and nothing recorded. `refundTo`: an address on the token's chain. */
  HttpApiEndpoint.post("quote", "/topup/quote", {
    payload: Schema.Struct({
      originAsset: Schema.String,
      usdc: MicroUsdc,
      refundTo: Schema.String.check(Schema.isMaxLength(128)),
      dry: Schema.optional(Schema.Boolean)
    }),
    success: TopUpQuote,
    error: TopUpUnavailable
  }),
  HttpApiEndpoint.get("status", "/topup/status", {
    query: { depositAddress: Schema.String },
    success: TopUpStatus,
    error: TopUpUnavailable
  }),
  /** USDT or ORE in the customer's wallet into their Balance: `amount` in the token's base units, all of it by default. */
  HttpApiEndpoint.post("swap", "/topup/swap", {
    payload: Schema.Struct({
      assetId: Schema.String,
      amount: Schema.optional(Schema.String.check(Schema.isPattern(/^[1-9]\d{0,29}$/)))
    }),
    success: SwapTx,
    error: TopUpUnavailable
  }),
  /** The app paid this Top-Up from the customer's wallet: its transaction, kept and passed on to 1Click. */
  HttpApiEndpoint.post("sent", "/topup/sent", {
    payload: Schema.Struct({ depositAddress: Schema.String, txHash: Schema.String }),
    success: HttpApiSchema.NoContent,
    error: TopUpUnavailable
  }),
  /** A Top-Up the customer hasn't paid into leaves their list. Money sent anyway still arrives, and it's listed again. */
  HttpApiEndpoint.post("dismiss", "/topup/dismiss", {
    payload: Schema.Struct({ depositAddress: Schema.String }),
    success: HttpApiSchema.NoContent,
    error: TopUpUnavailable
  }),
  /** The customer's Top-Ups still on their way, and those that ended in the last day. */
  HttpApiEndpoint.get("transfers", "/topup/transfers", { success: Schema.Array(Transfer), error: TopUpUnavailable })
).middleware(Authorization) {}

/** A transaction the customer signs and we pay for: unsigned, with the token that binds its bytes. */
export class PreparedTransaction extends Schema.Class<PreparedTransaction>("PreparedTransaction")({
  transaction: Schema.String.check(Schema.isMaxLength(4096)),
  token: Schema.String.check(Schema.isMaxLength(128))
}) {}

// ---------- admin (whitelisted accounts only; everyone else gets NotFound) ----------

export class AdminInvalid extends Schema.TaggedError<AdminInvalid>()(
  "AdminInvalid",
  { message: Schema.String },
  { httpApiStatus: 400 }
) {}

const Address = Schema.String.check(Schema.isMaxLength(64))
const Amount = MicroUsdc.check(Schema.isGreaterThan(0))
const Setting = MicroUsdc.check(Schema.isGreaterThanOrEqualTo(0))
const Lamports = Schema.Int.check(Schema.isGreaterThan(0))

/**
 * One owner transaction for the Admin panel (ADR-0015). Each `_tag` is the program instruction it becomes: the server
 * builds it with our fee payer, the owner's own wallet signs it (the proposed owner's, for `accept_owner`), and
 * `/transactions/submit` sends it. Proceeds go to the owner's USDC account or the Pay Wallet's; the reserve only to
 * the owner's, as the program allows. The two `fund_` actions aren't the program's: plain transfers from the owner's
 * wallet to our fee payer or the Pay Wallet, to `to` as the panel shows it, which the server checks is ours.
 */
export const OwnerAction = Schema.Union([
  Schema.TaggedStruct("set_paused", { paused: Schema.Boolean }),
  /** `fixed` null is off; the share is required and at most 50%, as the program checks. */
  Schema.TaggedStruct("set_cashback_cap", {
    fixed: Schema.NullOr(Amount),
    reserveBps: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5_000 }))
  }),
  Schema.TaggedStruct("set_repay_cap", { daily: Setting }),
  Schema.TaggedStruct("set_min_lucky_checkout", { amount: Setting }),
  Schema.TaggedStruct("fund_reserve", { amount: Amount }),
  Schema.TaggedStruct("withdraw_reserve", { amount: Amount }),
  Schema.TaggedStruct("withdraw_proceeds", { amount: Amount, to: Schema.Literals(["owner", "payWallet"]) }),
  /** SOL from the owner's wallet to our fee payer, `to`. */
  Schema.TaggedStruct("fund_fee_payer", { lamports: Lamports, to: Address }),
  /** USDC from the owner's USDC account to the Pay Wallet's, `to` (`Config.pay_wallet`). */
  Schema.TaggedStruct("fund_pay_wallet", { amount: Amount, to: Address }),
  Schema.TaggedStruct("set_operator", { operator: Address }),
  /** The new Pay Wallet's own address: its USDC account is what the program keeps. */
  Schema.TaggedStruct("set_pay_wallet", { payWallet: Address }),
  /** null withdraws a proposal. */
  Schema.TaggedStruct("propose_owner", { newOwner: Schema.NullOr(Address) }),
  Schema.TaggedStruct("accept_owner", {}),
  /** The guardian can only pause; null removes it. */
  Schema.TaggedStruct("set_guardian", { guardian: Schema.NullOr(Address) }),
  /** The verifier co-signs what repays the Pay Wallet (ADR-0018); null removes it. */
  Schema.TaggedStruct("set_verifier", { verifier: Schema.NullOr(Address) }),
  /** Replaces the program with the build in `buffer`, signed by the upgrade authority, which must hold the buffer (deploy/README.md). */
  Schema.TaggedStruct("upgrade", { buffer: Address })
])
export type OwnerAction = typeof OwnerAction.Type

/**
 * Money back from our fee payer (SOL) or the Pay Wallet (USDC), signed by the server: it only ever goes to the program's
 * owner, the owner's wallet or USDC account, never anywhere the request names.
 */
export const AdminWithdraw = Schema.Union([
  Schema.TaggedStruct("feePayer", { lamports: Lamports }),
  Schema.TaggedStruct("payWallet", { amount: Amount })
])
export type AdminWithdraw = typeof AdminWithdraw.Type

/**
 * Money from our fee payer (SOL) or the Pay Wallet (USDC) to any wallet `to`: only once the owner's own wallet signs the
 * request's text (`withdrawRequest`, then `withdrawApproved`). `to` is a wallet's own address, never a token account.
 */
export const AdminWithdrawTo = Schema.Union([
  Schema.TaggedStruct("feePayer", { lamports: Lamports, to: Address }),
  Schema.TaggedStruct("payWallet", { amount: Amount, to: Address })
])
export type AdminWithdrawTo = typeof AdminWithdrawTo.Type

/** A withdrawal waiting for the owner: the text its wallet signs (what moves, from where, to where, until when). */
export class WithdrawApproval extends Schema.Class<WithdrawApproval>("WithdrawApproval")({
  id: Schema.String,
  message: Schema.String
}) {}

/**
 * Where the admins hear our fee payer's SOL (lamports) or the Pay Wallet's USDC (micro-USDC) is low, and its card says
 * Low: up to a million of either unit's whole (1,000 SOL, $1,000,000).
 */
export const AlertLine = Schema.Struct({
  role: Schema.Literals(["feePayer", "payWallet"]),
  below: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_000_000_000_000 }))
})

/** Rows the admin's Purchases and Users pages get at most, newest first. */
export const ADMIN_LIST_LIMIT = 300

/** A purchase that needs a look: stuck for a human, or open longer than it should be. */
export class AttentionPurchase extends Schema.Class<AttentionPurchase>("AttentionPurchase")({
  id: Schema.String,
  accountId: Schema.String,
  voucherName: Schema.String,
  value: Schema.String,
  step: Schema.String,
  error: Schema.optional(Schema.String),
  attempts: Schema.Int,
  createdAt: Schema.String,
  /** "Retry now" is safe for it: an open purchase, or one that gave up at a step the program can repeat. */
  retryable: Schema.Boolean
}) {}

/**
 * A card we paid Bitrefill for that it didn't deliver: what claiming Bitrefill's refund to the Pay Wallet needs, and where
 * the customer's own refund is (ADR-0016).
 */
export class UndeliveredCard extends Schema.Class<UndeliveredCard>("UndeliveredCard")({
  purchaseId: Schema.String,
  checkoutId: Schema.String,
  accountId: Schema.String,
  voucherName: Schema.String,
  value: Schema.String,
  invoiceId: Schema.String,
  /** Our payment of the invoice, and when it landed. */
  payTx: Schema.String,
  paidAt: Schema.optional(Schema.String),
  /** The card's price: what Bitrefill owes us back for it. */
  amount: MicroUsdc,
  /** What the checkout's payment advanced from the Vault (0: the float paid it all). */
  advance: MicroUsdc,
  /** The customer's refund: back at once ("paid"), or partly owed from the Pay Wallet ("pending", then "paidLater"). */
  refund: Schema.Literals(["paid", "pending", "paidLater"]),
  /** The part that was owed from the Pay Wallet. */
  refundPending: Schema.optional(MicroUsdc),
  /** The transaction that paid the customer back: the settlement, or the later payment. */
  refundTx: Schema.optional(Schema.String),
  /**
   * Bitrefill's refund to the Pay Wallet, once it arrived: its transaction, when, and who said so ("server" when the
   * server found it). `unsure`: the server found it by its amount, but it didn't come from the address we paid.
   * `short`: what it fell short of what was owed, taken as Bitrefill's fee since Bitrefill said it refunded.
   */
  claimed: Schema.optional(Schema.Struct({
    tx: Schema.String,
    at: Schema.String,
    by: Schema.String,
    unsure: Schema.optional(Schema.Boolean),
    short: Schema.optional(MicroUsdc)
  })),
  /** Bitrefill's own word, from its invoice: whether it refunded the failed cards, and whether it saw our payment (missing until read). */
  bitrefillRefunded: Schema.Literals(["yes", "no", "unknown"]),
  paymentSeen: Schema.optional(Schema.Boolean),
  /** No refund yet, REFUND_DUE_DAYS after we paid: time to ask Bitrefill support. */
  overdue: Schema.Boolean
}) {}

export class AdminOverview extends Schema.Class<AdminOverview>("AdminOverview")({
  cluster: Schema.Literals(["localnet", "devnet", "mainnet"]),
  program: Schema.Struct({
    id: Schema.String,
    owner: Schema.String,
    /** Proposed by the owner; becomes the owner when it accepts. */
    pendingOwner: Schema.optional(Schema.String),
    operator: Schema.String,
    usdcMint: Schema.String,
    vault: Schema.String,
    /** The Pay Wallet's USDC account, which `settle` repays. */
    payWallet: Schema.String,
    paused: Schema.Boolean,
    /** A key that can only pause, so a pause never waits on the owner. */
    guardian: Schema.optional(Schema.String),
    /** A key off our VM that co-signs every settle that confirms a card and every advance (ADR-0018). */
    verifier: Schema.optional(Schema.String)
  }),
  /** An admin stopped new purchases on the server (any admin can, unlike the program's pause). */
  salesStopped: Schema.Boolean,
  reserve: Schema.Struct({
    free: MicroUsdc,
    locked: MicroUsdc,
    proceeds: MicroUsdc,
    /** The most Cashback one card can pay now: the lower of the Cashback Cap's limits. */
    maxCashback: MicroUsdc,
    /** The owner's Cashback Cap: a fixed amount (null is off) and a share of Free Reserve (basis points). */
    cashbackCap: Schema.Struct({ fixed: Schema.NullOr(MicroUsdc), reserveBps: Schema.Int }),
    /** A Checkout with Lucky cards plays at least this much Lucky Amount (ADR-0015). */
    minLuckyCheckout: MicroUsdc,
    /** USDC the Vault holds in all. */
    held: MicroUsdc,
    /** Customers' money in the Vault: what it holds minus the reserve and Proceeds. Negative means it holds less than it owes. */
    customers: Schema.Int
  }),
  /**
   * `settle` repays the Pay Wallet, and `advance` sends it what its float lacks for a payment, up to this much a day in
   * all; past it, prices wait as Proceeds and advances are refused (ADR-0016). `advanced`: advances not yet taken back
   * by delivered cards. `refundsPending`: refunds the Pay Wallet owes customers for cards that failed after an advance.
   */
  repay: Schema.Struct({ dailyCap: MicroUsdc, repaidToday: MicroUsdc, advanced: MicroUsdc, refundsPending: MicroUsdc }),
  stats: Schema.Struct({ luckySettled: Schema.Int, luckyAmountTotal: MicroUsdc, luckyPaidTotal: MicroUsdc }),
  /** Our keys' balances and where the Monitor alerts: the fee payer's SOL (lamports), the Pay Wallet's USDC. */
  keys: Schema.Array(Schema.Struct({
    role: Schema.Literals(["feePayer", "payWallet"]),
    /** The wallet: where to send it SOL or USDC. */
    address: Schema.String,
    /** The Pay Wallet's USDC account, which the program pays and repays: a detail, never where to send (an exchange can strand USDC sent to it). */
    usdcAccount: Schema.optional(Schema.String),
    balance: Schema.String,
    /** The admins hear when it drops under this (`alertLine` changes it). */
    alertBelow: Schema.String,
    /** What Withdraw can take: the fee payer keeps enough for its own fees, the Pay Wallet the refunds it owes. */
    withdrawable: Schema.String
  })),
  purchases: Schema.Struct({
    today: Schema.Int,
    deliveredToday: Schema.Int,
    /** The oldest purchases that need a look (closest to the customer's Reclaim), at most 20 of them... */
    attention: Schema.Array(AttentionPurchase),
    /** ...and how many need one in all. */
    attentionTotal: Schema.Int
  }),
  /** How cards are bought (ADR-0012): as a guest with the customer's Checkout Email, or on their own Bitrefill account. */
  checkout: Schema.Struct({
    guest: Schema.Boolean,
    /** Customers who have given a Checkout Email. */
    emails: Schema.Int,
    /** Customers whose cards are bought on their own Bitrefill account (Connect Bitrefill). */
    connected: Schema.Int,
    /** Bitrefill's limits for one Checkout Email: cards a day, and USD a day and a month. */
    limits: Schema.Struct({ orders: Schema.Int, daily: MicroUsdc, monthly: MicroUsdc }),
    /** The busiest Checkout Email: its cards and spend in the last 24 hours, and its spend in 30 days. */
    busiest: Schema.Struct({ orders: Schema.Int, daily: MicroUsdc, monthly: MicroUsdc })
  }),
  /** What every card the Pay Wallet paid, a guest's or on a customer's own Bitrefill account, has used of our paying address's own limits at Bitrefill (ADR-0015). */
  paying: Schema.Struct({
    daily: MicroUsdc,
    monthly: MicroUsdc,
    limits: Schema.Struct({ daily: MicroUsdc, monthly: MicroUsdc })
  }),
  /** Cards we paid Bitrefill for that it didn't deliver: the ones whose refund from Bitrefill hasn't arrived first, then the latest. */
  undelivered: Schema.Array(UndeliveredCard)
}) {}

/** A transaction that landed: its signature. */
export class Submitted extends Schema.Class<Submitted>("Submitted")({ signature: Schema.String }) {}

/** A build uploaded for an upgrade (deploy/README.md), as the owner checks it before signing. */
export class AdminBuffer extends Schema.Class<AdminBuffer>("AdminBuffer")({
  address: Schema.String,
  /** solana-verify's executable hash: the release's must match the one in CI's program-build summary. */
  hash: Schema.String,
  /** Bytes the build needs. */
  size: Schema.Int,
  /** Who may use it: an upgrade needs the program's upgrade authority. */
  authority: Schema.NullOr(Schema.String),
  /** The program as it runs now: its hash, its upgrade authority (null: it can never change), and its room for a build in bytes. */
  program: Schema.Struct({ hash: Schema.String, upgradeAuthority: Schema.NullOr(Schema.String), room: Schema.Int })
}) {}

/** One purchase as the admin's Purchases page lists it: everything but the Redemption Data. */
export class AdminPurchase extends Schema.Class<AdminPurchase>("AdminPurchase")({
  id: Schema.String,
  /** The checkout it was bought in. A Cart's cards share one invoice and one payment from the Pay Wallet: `payAmount` is the checkout's. */
  checkoutId: Schema.String,
  accountId: Schema.String,
  voucherName: Schema.String,
  value: Schema.String,
  /** The currency `value` is in, as on Purchase; missing on purchases made before it was kept. */
  currency: Schema.optional(Schema.String),
  step: Schema.String,
  mode: Schema.optional(Mode),
  referencePrice: MicroUsdc,
  maxPrice: Schema.optional(MicroUsdc),
  /** What the customer finally paid and got back: set once a Lucky Buy draws, or a Normal one is delivered. */
  paid: Schema.optional(MicroUsdc),
  cashback: Schema.optional(MicroUsdc),
  error: Schema.optional(Schema.String),
  attempts: Schema.Int,
  invoiceId: Schema.optional(Schema.String),
  /** A guest order's payment from the Pay Wallet (ADR-0015): its transaction, and the USDC it sends. */
  payTx: Schema.optional(Schema.String),
  payAmount: Schema.optional(MicroUsdc),
  admitTx: Schema.optional(Schema.String),
  settleTx: Schema.optional(Schema.String),
  createdAt: Schema.String,
  /** When our payment to Bitrefill landed. */
  paidAt: Schema.optional(Schema.String),
  /** Bitrefill's own times for its invoice: created, our payment seen and confirmed, every card delivered. */
  bitrefillTimes: Schema.optional(Schema.Struct({
    created: Schema.optional(Schema.String),
    detected: Schema.optional(Schema.String),
    confirmed: Schema.optional(Schema.String),
    delivered: Schema.optional(Schema.String)
  })),
  updatedAt: Schema.String
}) {}

/** Something a customer linked in Privy: a way they sign in (email, google, telegram, an outside wallet like Phantom…). */
export class AdminLogin extends Schema.Class<AdminLogin>("AdminLogin")({
  /** Privy's type without "_oauth": email, google, apple, telegram, twitter, discord, phone, wallet… */
  kind: Schema.String,
  /** The address, @username, phone number or wallet address. */
  value: Schema.String,
  /** A name, or the wallet app (phantom). */
  detail: Schema.optional(Schema.String)
}) {}

/** One customer as the admin's Users page lists it. `balance` is missing when the chain didn't answer. */
export class AdminUser extends Schema.Class<AdminUser>("AdminUser")({
  accountId: Schema.String,
  firstSeen: Schema.String,
  /** From their latest sign-in: their Privy user, what they've linked, and what they signed up with (known only for
   * people whose Privy account was new when they first signed in here). */
  privyId: Schema.optional(Schema.String),
  logins: Schema.Array(AdminLogin),
  createdWith: Schema.optional(AdminLogin),
  lastSignIn: Schema.optional(Schema.String),
  balance: Schema.optional(MicroUsdc),
  perPurchaseLimit: Schema.optional(Schema.String),
  dailyLimit: Schema.optional(Schema.String),
  telegram: Schema.optional(Schema.String),
  purchases: Schema.Int,
  delivered: Schema.Int,
  /** Paid for delivered cards, and Cashback they got back. */
  spent: MicroUsdc,
  cashback: MicroUsdc,
  lastPurchaseAt: Schema.optional(Schema.String),
  /** They've given a Checkout Email (ADR-0012); the email itself stays sealed. */
  checkoutEmail: Schema.Boolean,
  /** Their cards are bought on their own Bitrefill account. */
  bitrefillConnected: Schema.Boolean
}) {}

const whole = (minimum: number, maximum: number) => Schema.Int.check(Schema.isBetween({ minimum, maximum }))

/**
 * How the server looks up Bitrefill's prices (Lookups.ts): each visitor on a guest login of their own, which Bitrefill
 * allows 30 lookups a minute, and behind it the shared allowance on our API key, as before. Admins change these.
 */
export const LookupSettings = Schema.Struct({
  /** Off: every lookup uses the shared allowance. */
  enabled: Schema.Boolean,
  /** Lookups a minute one visitor's login makes while browsing. Their purchase may take it to 28, under Bitrefill's 30. */
  perVisitor: whole(1, 28),
  /** New logins one IP (an IPv6 /64) may get in a minute, and in an hour. */
  newPerIpMinute: whole(1, 60),
  newPerIpHour: whole(1, 1_000),
  /** New logins a minute for everyone together, kept under what Bitrefill's login endpoint takes. */
  newPerMinute: whole(1, 600),
  /** A login unused this many minutes is dropped. */
  idleMinutes: whole(1, 360),
  /** The most logins kept at once: past it, the one unused longest goes. */
  maxKept: whole(100, 100_000),
  /** After 3 failed logins in a row, no new one for this many minutes. */
  pauseMinutes: whole(1, 240),
  /**
   * The shared allowance a minute, on our API key: a purchase's lookups, browsing's share of those, the part of
   * browsing's kept for cards never priced yet, and extra for cards no listing knows (a new card, or a mistyped link).
   */
  shared: Schema.Struct({
    purchase: whole(1, 27),
    browse: whole(1, 27),
    firstView: whole(0, 26),
    unlisted: whole(0, 10)
  }).check(Schema.makeFilter((s) => {
    const issues: Array<Schema.FilterIssue> = []
    if (s.purchase + s.unlisted > 27) {
      issues.push({ path: ["unlisted"], issue: "A purchase's and unknown cards' lookups together stay at 27 or under" })
    }
    if (s.browse > s.purchase) issues.push({ path: ["browse"], issue: "Browsing can't have more than a purchase" })
    if (s.firstView >= s.browse) issues.push({ path: ["firstView"], issue: "Keep fewer than browsing has" })
    return issues
  }))
}).check(Schema.makeFilter((s) =>
  s.newPerIpHour >= s.newPerIpMinute
    ? undefined
    : { path: ["newPerIpHour"], issue: "An hour can't allow fewer than a minute" }
))
export type LookupSettings = typeof LookupSettings.Type

/** What a pool of guest logins did lately (price lookups or orders), for the admin panel. */
export class LoginStats extends Schema.Class<LoginStats>("LoginStats")({
  /** Logins kept now. */
  active: Schema.Int,
  /** New logins in the last minute and the last hour. */
  newLastMinute: Schema.Int,
  newLastHour: Schema.Int,
  /** Calls in the last hour on visitors' or customers' own logins, and on the shared one instead (no login: off, capped or paused). */
  ownLastHour: Schema.Int,
  sharedLastHour: Schema.Int,
  /** Logins Bitrefill refused or didn't answer in the last hour. */
  failedLastHour: Schema.Int,
  /** No new logins until then (ms since 1970), after failures in a row. */
  pausedUntil: Schema.optional(Schema.Number)
}) {}

export class AdminLookups extends Schema.Class<AdminLookups>("AdminLookups")({
  settings: LookupSettings,
  defaults: LookupSettings,
  stats: LoginStats
}) {}

/**
 * How guest orders reach Bitrefill (OrderLogins.ts): each customer's orders and delivery checks on a guest login of
 * their own, which Bitrefill allows 30 calls a minute, and behind it the one shared guest login, as before.
 */
export const OrderLoginSettings = Schema.Struct({
  /** Off: every order and delivery check uses the shared guest login. */
  enabled: Schema.Boolean,
  /** Calls a minute on one customer's login (an order is 1, a card on its way about 12), under Bitrefill's 30. */
  perCustomer: whole(1, 28),
  /** New logins one customer may get in an hour. */
  newPerCustomerHour: whole(1, 60),
  /** New logins a minute for everyone together. */
  newPerMinute: whole(1, 600),
  /** A login unused this many minutes is dropped. */
  idleMinutes: whole(5, 360),
  /** The most logins kept at once: past it, the one unused longest goes. */
  maxKept: whole(100, 100_000),
  /** After 3 failed logins in a row, no new one for this many minutes. */
  pauseMinutes: whole(1, 240),
  /** Delivery checks a minute on the shared guest login, for everyone without a login of their own; the rest of its 30 place orders. */
  sharedPolls: whole(1, 25)
})
export type OrderLoginSettings = typeof OrderLoginSettings.Type

export class AdminOrderLogins extends Schema.Class<AdminOrderLogins>("AdminOrderLogins")({
  settings: OrderLoginSettings,
  defaults: OrderLoginSettings,
  stats: LoginStats
}) {}

/** One Telegram chat as the admin's Chats page lists it (ADR-0019). */
export class AdminChat extends Schema.Class<AdminChat>("AdminChat")({
  chatId: Schema.String,
  /** The account linked to it when it was last recorded, if any. */
  accountId: Schema.optional(Schema.String),
  /** Their @username, or their name in Telegram, from their latest message. */
  name: Schema.optional(Schema.String),
  /** Everything recorded both ways, and what the bot sent that Telegram didn't take. */
  messages: Schema.Int,
  failed: Schema.Int,
  lastAt: Schema.String
}) {}

/** One thing in a chat's record: what came in, what the bot sent or changed, or one completion of the Agent's model. */
export class AdminChatEntry extends Schema.Class<AdminChatEntry>("AdminChatEntry")({
  key: Schema.String,
  at: Schema.String,
  from: Schema.Literals(["customer", "bot", "model"]),
  /** What it was, in a few words: "Message", "Photo", "Tap", "Blocked the bot", "Buttons removed", "Tool calls"… */
  what: Schema.String,
  text: Schema.optional(Schema.String),
  /** The buttons under a message the bot sent. */
  buttons: Schema.optional(Schema.Array(Schema.String)),
  /** Telegram's id for the message in the chat. */
  messageId: Schema.optional(Schema.Number),
  /** For the bot: whether Telegram took it; missing while no answer was recorded. */
  delivered: Schema.optional(Schema.Boolean),
  error: Schema.optional(Schema.String),
  /** What a notice was about: "checkout:<id>", "swap:<id>". */
  about: Schema.optional(Schema.String),
  /** For the model: whether its signature verified against the attested TEE (an unverified reply was never shown). */
  verified: Schema.optional(Schema.Boolean),
  /** For the model: NEAR AI's id for it, which its proof is read by. */
  completionId: Schema.optional(Schema.String)
}) {}

/** A chat's record, oldest first, up to ADMIN_LIST_LIMIT messages at a time. */
export class AdminChatLog extends Schema.Class<AdminChatLog>("AdminChatLog")({
  chatId: Schema.String,
  accountId: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  entries: Schema.Array(AdminChatEntry),
  /** Pass as `before` for what came before these; missing when these go back to the start. */
  older: Schema.optional(Schema.String)
}) {}

/**
 * One completion of the Agent's model with what proves it (ADR-0019): the exact request and response, whose SHA-256
 * hashes NEAR AI's signature covers, the key the signature recovers to, the TEE check it was verified against, and the
 * report that first bound that key to its TEE, exactly as NEAR AI sent it.
 */
export class AdminProof extends Schema.Class<AdminProof>("AdminProof")({
  id: Schema.String,
  at: Schema.String,
  accountId: Schema.String,
  chatId: Schema.optional(Schema.String),
  verified: Schema.Boolean,
  request: Schema.String,
  response: Schema.String,
  signature: Schema.optional(Schema.Struct({ text: Schema.String, signature: Schema.String })),
  signer: Schema.optional(Schema.String),
  attestation: Schema.optional(Schema.Struct({
    nonce: Schema.String,
    checkedAt: Schema.String,
    model: Schema.String,
    ok: Schema.Boolean,
    checks: Schema.Array(Schema.Struct({ name: Schema.String, ok: Schema.Boolean }))
  })),
  evidence: Schema.optional(Schema.Struct({ nonce: Schema.String, checkedAt: Schema.String, report: Schema.String }))
}) {}

// Left out of /openapi.json: to anyone but an admin, these endpoints don't exist.
export class AdminApi extends HttpApiGroup.make("admin").add(
  /** 204 for an admin, NotFound for everyone else: decides whether the menu shows the Admin link. */
  HttpApiEndpoint.get("me", "/admin/me", { success: HttpApiSchema.NoContent, error: NotFound }),
  HttpApiEndpoint.get("overview", "/admin", { success: AdminOverview, error: NotFound }),
  /** The latest 300 purchases (ADMIN_LIST_LIMIT), or one account's latest 300; with `id`, only that purchase or that checkout's, however old. */
  HttpApiEndpoint.get("purchases", "/admin/purchases", {
    query: { account: Schema.optional(Schema.String), id: Schema.optional(Schema.String) },
    success: Schema.Array(AdminPurchase),
    error: NotFound
  }),
  HttpApiEndpoint.get("users", "/admin/users", { success: Schema.Array(AdminUser), error: NotFound }),
  /** The latest chats with the bot (ADR-0019), most recent first. */
  HttpApiEndpoint.get("chats", "/admin/chats", { success: Schema.Array(AdminChat), error: NotFound }),
  /** One chat's record; with `before`, what came before an earlier page. */
  HttpApiEndpoint.get("chat", "/admin/chats/:chatId", {
    params: { chatId: Schema.String },
    query: { before: Schema.optional(Schema.String) },
    success: AdminChatLog,
    error: NotFound
  }),
  /** One completion of the Agent's model with its proof. */
  HttpApiEndpoint.get("proof", "/admin/completions/:id", {
    params: { id: Schema.String },
    success: AdminProof,
    error: NotFound
  }),
  /** Stops or restarts new purchases on the server, at once, without the owner's wallet. */
  HttpApiEndpoint.post("sales", "/admin/sales", {
    payload: Schema.Struct({ open: Schema.Boolean }),
    success: ShopStatus,
    error: NotFound
  }),
  /** How Bitrefill's prices are looked up (LookupSettings), and what the lookups did lately. */
  HttpApiEndpoint.get("lookups", "/admin/lookups", { success: AdminLookups, error: NotFound }),
  HttpApiEndpoint.post("setLookups", "/admin/lookups", {
    payload: LookupSettings,
    success: AdminLookups,
    error: NotFound
  }),
  /** How guest orders reach Bitrefill (OrderLoginSettings), and what those logins did lately. */
  HttpApiEndpoint.get("orderLogins", "/admin/order-logins", { success: AdminOrderLogins, error: NotFound }),
  HttpApiEndpoint.post("setOrderLogins", "/admin/order-logins", {
    payload: OrderLoginSettings,
    success: AdminOrderLogins,
    error: NotFound
  }),
  HttpApiEndpoint.post("retry", "/admin/purchases/:id/retry", {
    params: { id: Schema.String },
    success: HttpApiSchema.NoContent,
    error: [NotFound, PurchaseInvalid]
  }),
  /** A buffer holding a build for an upgrade, checked against the program. */
  HttpApiEndpoint.get("buffer", "/admin/buffers/:address", {
    params: { address: Address },
    success: AdminBuffer,
    error: [NotFound, AdminInvalid]
  }),
  /** An owner transaction, unsigned, for the owner's wallet to sign (paying its own fee) and `ownerSend` to send. */
  HttpApiEndpoint.post("owner", "/admin/owner", {
    payload: OwnerAction,
    success: PreparedTransaction,
    error: [NotFound, AdminInvalid]
  }),
  /** Sends an owner transaction as the owner's wallet signed it, and waits until it lands. */
  HttpApiEndpoint.post("ownerSend", "/admin/owner/send", {
    payload: Schema.Struct({ transaction: Schema.String.check(Schema.isMaxLength(4096)) }),
    success: Submitted,
    error: [NotFound, AdminInvalid]
  }),
  /** Changes where the admins hear our fee payer or the Pay Wallet is low. */
  HttpApiEndpoint.post("alertLine", "/admin/alert-line", {
    payload: AlertLine,
    success: HttpApiSchema.NoContent,
    error: [NotFound]
  }),
  /** Money back to the owner from our fee payer or the Pay Wallet; waits until it lands. */
  HttpApiEndpoint.post("withdraw", "/admin/withdraw", {
    payload: AdminWithdraw,
    success: Submitted,
    error: [NotFound, AdminInvalid]
  }),
  /** Asks to send money from one of our keys to another wallet: the text the owner's wallet must sign, good for 10 minutes. */
  HttpApiEndpoint.post("withdrawRequest", "/admin/withdraw/request", {
    payload: AdminWithdrawTo,
    success: WithdrawApproval,
    error: [NotFound, AdminInvalid]
  }),
  /** Sends a requested withdrawal once the owner's wallet signed its text (`signature`, base64); waits until it lands. */
  HttpApiEndpoint.post("withdrawApproved", "/admin/withdraw/approved", {
    payload: Schema.Struct({
      id: Schema.String.check(Schema.isMaxLength(64)),
      signature: Schema.String.check(Schema.isMaxLength(128))
    }),
    success: Submitted,
    error: [NotFound, AdminInvalid]
  }),
  /** Bitrefill's refund for a checkout's undelivered cards reached the Pay Wallet, in transaction `tx`. */
  HttpApiEndpoint.post("claimed", "/admin/checkouts/:id/claimed", {
    params: { id: Schema.String },
    payload: Schema.Struct({ tx: Schema.String.check(Schema.isMaxLength(128)) }),
    success: HttpApiSchema.NoContent,
    error: [NotFound, AdminInvalid]
  }),
  /** The refund recorded for a checkout isn't Bitrefill's (the server's mark, or an admin's): clear it. */
  HttpApiEndpoint.post("unclaimed", "/admin/checkouts/:id/unclaimed", {
    params: { id: Schema.String },
    success: HttpApiSchema.NoContent,
    error: [NotFound]
  })
).middleware(Authorization).annotate(OpenApi.Exclude, true) {}

// ---------- deposits and customer-signed transactions (ADR-0015) ----------

/** A swap-paid token (USDT, ORE) sitting at the Deposit Address: one tap swaps it into the Balance (TopUpApi.swap). */
export class HeldToken extends Schema.Class<HeldToken>("HeldToken")({
  /** As in TopUpAsset and TopUpApi.swap. */
  assetId: Schema.String,
  symbol: Schema.String,
  /** Base units. */
  amount: Schema.String,
  decimals: Schema.Number
}) {}

/**
 * The customer's Deposit Address (their Privy wallet), whether its one-time approval stands, USDC waiting there, and
 * any swap-paid token there (none when swaps are off).
 */
export class DepositAddress extends Schema.Class<DepositAddress>("DepositAddress")({
  address: Schema.String,
  approved: Schema.Boolean,
  waiting: Schema.Number,
  held: Schema.Array(HeldToken)
}) {}

/**
 * The customer's Customer account in the program, amounts in micro-USDC as strings ("No limit" is u64's maximum).
 * `day` is days since 1970 (UTC): `spent_today` counts only on that day.
 */
export const CustomerAccount = Schema.Struct({
  balance: Schema.String,
  per_purchase_limit: Schema.String,
  daily_limit: Schema.String,
  day: Schema.Number,
  spent_today: Schema.String,
  default_mode: Mode,
  premiums_paid: Schema.String,
  cashback_received: Schema.String
})
export type CustomerAccount = typeof CustomerAccount.Type

export class DepositsApi extends HttpApiGroup.make("deposits").add(
  /** null until the one-time approval opens it. */
  HttpApiEndpoint.get("account", "/account", { success: Schema.NullOr(CustomerAccount), error: ChainUnavailable }),
  HttpApiEndpoint.get("address", "/deposits/address", { success: DepositAddress, error: PurchaseInvalid }),
  HttpApiEndpoint.post("approval", "/deposits/approval", {
    payload: Schema.Struct({ mode: Mode }),
    success: PreparedTransaction,
    error: PurchaseInvalid
  }),
  HttpApiEndpoint.post("submit", "/transactions/submit", {
    payload: PreparedTransaction,
    success: Submitted,
    error: PurchaseInvalid
  }),
  /** What a withdrawal to `to` pays to open its USDC account, in micro-USDC: 0 when it has one. */
  HttpApiEndpoint.get("withdrawalFee", "/deposits/withdrawal-fee", {
    query: { to: Schema.String.check(Schema.isMaxLength(64)) },
    success: Schema.Struct({ fee: Schema.Int }),
    error: PurchaseInvalid
  }),
  /** `amount` leaves the Balance; `fee`, the most of it the customer agreed to pay for opening `to`'s USDC account. */
  HttpApiEndpoint.post("withdrawal", "/transactions/withdrawal", {
    payload: Schema.Struct({
      amount: Schema.Int.check(Schema.isGreaterThan(0)),
      to: Schema.String.check(Schema.isMaxLength(64)),
      fee: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)))
    }),
    success: PreparedTransaction,
    error: PurchaseInvalid
  }),
  HttpApiEndpoint.post("limits", "/transactions/limits", {
    payload: Schema.Struct({
      perPurchase: Schema.String.check(Schema.isPattern(/^\d{1,20}$/)),
      daily: Schema.String.check(Schema.isPattern(/^\d{1,20}$/))
    }),
    success: PreparedTransaction,
    error: PurchaseInvalid
  }),
  HttpApiEndpoint.post("defaultMode", "/transactions/default-mode", {
    payload: Schema.Struct({ mode: Mode }),
    success: PreparedTransaction,
    error: PurchaseInvalid
  }),
  HttpApiEndpoint.post("reclaim", "/transactions/reclaim", {
    payload: Schema.Struct({ purchaseId: Schema.String.check(Schema.isMaxLength(64)) }),
    success: PreparedTransaction,
    error: PurchaseInvalid
  })
).middleware(Authorization) {}

export class Api
  extends HttpApi.make("luckout").add(SystemApi).add(CatalogApi).add(AuthApi).add(SessionApi).add(PurchasesApi).add(
    TelegramApi
  ).add(TopUpApi).add(AdminApi).add(DepositsApi)
{}
