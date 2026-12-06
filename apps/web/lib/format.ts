// Only Effect-free entry points here: the landing page formats prices, and the root of @luckout/api would
// pull the whole API schema into it.
import { tokenAmount } from "@luckout/api/amounts"
import { noLimit } from "@luckout/api/limits"

const fmt = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" })
/** micro-USDC → "$5.53" (display only; amounts stay integers everywhere else). */
export const usd = (micro: number | string) => fmt.format(Number(micro) / 1e6)
/** micro-USDC → whole cents, rounded up, in integers only: how every price is shown. */
export const centsUp = (micro: number) => (micro - (micro % 10_000)) / 10_000 + (micro % 10_000 > 0 ? 1 : 0)
/** Whole cents → "$5.53". */
export const usdCents = (cents: number) => fmt.format(cents / 100)
/** What the customer pays, rounded up to the cent: never show less than what leaves their balance. */
export const usdUp = (micro: number | string) => usdCents(centsUp(Number(micro)))
/** A balance, rounded down to the cent: never show more than is there (prices round up, so the two add up). */
export const usdDown = (micro: number | string) => fmt.format(Math.floor(Number(micro) / 10_000) / 100)

/**
 * A Draw's Cashback (above zero) as its label: whole cents rounded down, so never more than was credited, and one
 * under a cent said as such rather than a gold "$0.00 back".
 */
export const backText = (micro: number) => micro < 10_000 ? "Under $0.01 back" : `${usdDown(micro)} back`

/** micro-USDC (never negative) → whole cents, rounded down, in integers only. */
const centsDown = (micro: number) => (micro - (micro % 10_000)) / 10_000

/**
 * One row of a Lucky Buy's outcome list as shown, in whole cents. `samePct`: every outcome in it has `pct`. `free`: 100%
 * off, where everything paid comes back (its `price` is 0, whatever the cents of what was paid).
 */
export interface ShownOutcome {
  price: number
  cashback: number
  pct: number
  samePct: boolean
  chanceBps: number
  free: boolean
}

/**
 * The outcome list in whole cents that never promises more than happens: the Cashback rounds down to the cent, so it's
 * never more than is credited, and "you pay" is the price paid now (rounded up, as charged) minus that Cashback, so every
 * row adds up and no price reads below what it is. Outcomes that read the same are one row with their chances summed;
 * a Cashback under a cent joins "No cashback". 100% off keeps its own row. Input is ordered most expensive first, as
 * pricedOutcomes gives it; so is the result. Shown wherever outcomes are: the list, the bar and a tile's chance.
 */
export const shownOutcomes = (
  maxPrice: number,
  outcomes: ReadonlyArray<{ price: number; pct: number; chanceBps: number }>
) => {
  const now = centsUp(maxPrice)
  const rows: Array<ShownOutcome> = []
  for (const o of outcomes) {
    const free = o.price === 0
    const cashback = centsDown(maxPrice - o.price)
    const price = free ? 0 : now - cashback
    const same = rows.find((r) => r.free === free && r.price === price)
    if (same) {
      same.chanceBps += o.chanceBps
      same.samePct &&= same.pct === o.pct
    } else rows.push({ price, cashback, pct: o.pct, samePct: true, chanceBps: o.chanceBps, free })
  }
  return rows
}

/** The chance, in basis points, of a Cashback as the outcome list shows it: one under a cent isn't one. */
export const shownCashbackBps = (rows: ReadonlyArray<ShownOutcome>) =>
  rows.reduce((s, r) => s + (r.cashback > 0 ? r.chanceBps : 0), 0)

/**
 * Cart lines in whole cents that add up to the cart's total shown (rounded up): each line is its exact amount rounded
 * up, then the lines closest to their lower cent give a cent back until the sum matches, so each stays within a cent of
 * exact. "Each" (rounded up, like the line) only where count × each is the line shown.
 */
export const cartCents = (lines: ReadonlyArray<{ total: number; count: number; each?: number | undefined }>) => {
  const cents = lines.map((l) => centsUp(l.total))
  let over = cents.reduce((s, c) => s + c, 0) - centsUp(lines.reduce((s, l) => s + l.total, 0))
  const byRemainder = lines.map((_, i) => i).filter((i) => lines[i]!.total % 10_000 > 0).sort((a, b) =>
    (lines[a]!.total % 10_000) - (lines[b]!.total % 10_000)
  )
  for (const i of byRemainder) {
    if (over <= 0) break
    cents[i]!--
    over--
  }
  return lines.map((l, i) => {
    const each = l.each === undefined ? undefined : centsUp(l.each)
    return {
      cents: cents[i]!,
      each: each !== undefined && l.count > 1 && each * l.count === cents[i] ? each : undefined
    }
  })
}

export { tokenAmount }
/** What arrives, rounded down like tokenAmount; an amount below a stablecoin's cent reads "under 0.01", never "0.00". */
export const receivedAmount = (formatted: string, symbol: string) => {
  const shown = tokenAmount(formatted, symbol, "down")
  return Number(shown) === 0 && Number(formatted) > 0 ? "under 0.01" : shown
}
/** "$200.00 a purchase, $1,000.00 a day"; a limit that's off says so instead of an amount. */
export const limitsText = (per: number | string, daily: number | string) =>
  noLimit(per) && noLimit(daily)
    ? "No limits"
    : `${noLimit(per) ? "No per-purchase limit" : `${usd(per)} a purchase`}, ${
      noLimit(daily) ? "no daily limit" : `${usd(daily)} a day`
    }`
/** "12.5" of a token with `decimals` → its base units, without floating point. NaN if it isn't an amount or is too big to be exact. */
const toUnits = (typed: string, decimals: number) => {
  const m = new RegExp(`^(\\d+)(?:\\.(\\d{0,${decimals}}))?$`).exec(typed.trim())
  const v = m ? Number(m[1]) * 10 ** decimals + Number((m[2] ?? "").padEnd(decimals, "0")) : NaN
  return Number.isSafeInteger(v) ? v : NaN
}
/** Base units → "5.5" for an amount field: exact, trailing zeros trimmed, so toUnits(fieldText(u, d), d) === u. */
const fieldText = (units: number, decimals: number) => {
  const s = String(units).padStart(decimals + 1, "0")
  const frac = s.slice(-decimals).replace(/0+$/, "")
  return s.slice(0, -decimals) + (frac ? `.${frac}` : "")
}
/** "12.5" USDC → micro-USDC, without floating point. NaN if it isn't an amount or is too big to be exact. */
export const toMicro = (usdc: string) => toUnits(usdc, 6)
/** "0.25" SOL → lamports, as toMicro does USDC. */
export const toLamports = (sol: string) => toUnits(sol, 9)
/** lamports → "0.25" for an amount field, as `dollars` does micro-USDC. */
export const solField = (lamports: number) => fieldText(lamports, 9)
/**
 * What an amount field keeps of what was typed: digits and the decimal point. Phones set to a region that writes
 * "12,5" show only "," on the decimal keypad, so a lone comma is the decimal point; so is the Arabic decimal mark
 * (U+066B) or a full-width comma (U+FF0C), which would otherwise be dropped and make the amount ten times larger. A
 * comma with any other separator is left as typed for toMicro to refuse: a wrong guess at thousands separators
 * changes an amount a thousandfold.
 */
export const typedAmount = (typed: string) => {
  const kept = typed.replace(/[\u066B\uFF0C]/g, ",").replace(/[^\d.,]/g, "")
  return /^[^.,]*,[^.,]*$/.test(kept) ? kept.replace(",", ".") : kept
}
/** micro-USDC → "5.555555" for an amount field: exact, trailing zeros trimmed, so toMicro(dollars(m)) === m. */
export const dollars = (micro: number) => fieldText(micro, 6)

/** A card's amounts in its own currency, for a shop tile: "₹50 – ₹10,000", or "₹500" when there's one. */
export const faceValueRange = (currency: string, { min, max }: { min: number; max: number }) => {
  const one = (n: number) => {
    const digits = Number.isInteger(n) ? 0 : 2
    try {
      return new Intl.NumberFormat("en-US", {
        style: "currency",
        currency,
        minimumFractionDigits: digits,
        maximumFractionDigits: digits
      }).format(n)
    } catch {
      // Not a currency code Intl takes.
      return `${n} ${currency}`
    }
  }
  return min === max ? one(min) : `${one(min)} – ${one(max)}`
}

/** Bitrefill's product logo on its brand colour, from their image CDN. */
export const productImage = (image: string, background: string | undefined, size = 160) =>
  `https://www.bitrefill.com/content/cn/b_rgb%3A${
    (background ?? "#FFFFFF").replace("#", "")
  }%2Cc_pad%2Ch_${size}%2Cw_${size}/v1/${image}.webp`

/** Only plain https links from Redemption Data become clickable. */
export const safeLink = (link: string | undefined) => {
  try {
    return link && new URL(link).protocol === "https:" ? link : undefined
  } catch {
    return undefined
  }
}
