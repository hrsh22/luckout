// Token amounts as people read them, for 1Click Top-Ups and Jupiter swaps.

const STABLES = new Set(["USDC", "USDT"])
/**
 * A token amount people read: stablecoins to the cent, anything else to 6 significant digits. "up" for what
 * the customer sends (never shows less than leaves the wallet), "down" for what they get (never shows more).
 * "Send 1.07 USDC" is safe to follow: 1Click sends any extra back.
 */
export const tokenAmount = (formatted: string, symbol: string, dir: "up" | "down") => {
  const n = Number(formatted)
  if (!Number.isFinite(n) || n <= 0) return formatted
  const round = dir === "up" ? Math.ceil : Math.floor
  // The epsilon keeps exact values exact (1.07 stays 1.07, not 1.08) despite binary floating point.
  const step = STABLES.has(symbol) ? 0.01 : 10 ** (Math.floor(Math.log10(n)) - 5)
  const r = round(n / step + (dir === "up" ? -1e-9 : 1e-9)) * step
  return STABLES.has(symbol)
    ? r.toFixed(2)
    : r.toLocaleString("en-US", { maximumSignificantDigits: 6, useGrouping: false })
}

/** Base units → "12.5": exact, trailing zeros trimmed. */
export const formatUnits = (amount: string, decimals: number) => {
  const s = amount.replace(/^0+(?=\d)/, "").padStart(decimals + 1, "0")
  const whole = s.slice(0, s.length - decimals)
  const frac = s.slice(s.length - decimals).replace(/0+$/, "")
  return frac ? `${whole}.${frac}` : whole
}

/**
 * The least a FLEX_INPUT quote swaps, formatted like `amountInFormatted`; undefined when 1Click gave none. The token's
 * decimals come from the asset, or else from the quote's own amount and its formatted form.
 */
export const minimumOf = (
  q: { readonly amountIn: string; readonly amountInFormatted: string; readonly minAmountIn?: string | undefined },
  decimals?: number
) => {
  if (!q.minAmountIn) return undefined
  const d = decimals ?? Math.round(Math.log10(Number(q.amountIn) / Number(q.amountInFormatted)))
  return Number.isInteger(d) && d >= 0 ? formatUnits(q.minAmountIn, d) : undefined
}
