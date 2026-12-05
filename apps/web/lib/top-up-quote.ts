import { formatUnits, type HeldToken, type TopUpAsset } from "@luckout/api"

// Pure helpers for adding funds (ADR-0015): the Deposit Address's QR, the swap-paid tokens sitting there, and 1Click
// Top-Ups from other chains.

/**
 * The Deposit Address as a Solana Pay link for a token (USDC, by its mint): a wallet app that scans it opens a transfer
 * to it, of `amount` when given ("25", in the token's units). The plain address is shown beside it for exchanges.
 */
export const solanaPayUri = (address: string, mint: string, amount?: string) =>
  `solana:${address}?${amount ? `amount=${amount}&` : ""}spl-token=${mint}`

/**
 * A way to pay in Add funds: USDC on Solana straight to the Deposit Address (no asset), a token swapped there with a
 * tap (`asset.swap`), or a 1Click Top-Up from another chain.
 */
export interface Way {
  readonly id: string
  readonly symbol: string
  readonly chain: string
  readonly asset?: TopUpAsset
}

export const USDC_ON_SOLANA: Way = { id: "usdc-sol", symbol: "USDC", chain: "sol" }

/** After USDC on Solana, the ways most people have: exchanges' Solana USDT, Base USDC, Tron USDT, ETH and BTC. */
const FEATURED = ["USDT:sol", "USDC:base", "USDT:tron", "ETH:eth", "BTC:btc"]

/** The chains among `ways`, for filtering: Solana first, then in the order the ways list them (the common ones first). */
export const chainsOf = (ways: ReadonlyArray<Way>) => [...new Set(["sol", ...ways.map((w) => w.chain)])]

/** Every way to pay, the common ones first; the rest in the order given (sortAssets). */
export const waysToPay = (sorted: ReadonlyArray<TopUpAsset>): Array<Way> => {
  const ways = sorted.map((a): Way => ({ id: a.assetId, symbol: a.symbol, chain: a.chain, asset: a }))
  const rank = (w: Way) => {
    const i = FEATURED.indexOf(`${w.symbol}:${w.chain}`)
    return i < 0 ? FEATURED.length : i
  }
  return [
    USDC_ON_SOLANA,
    ...ways.map((w, i) => ({ w, i })).sort((a, b) => rank(a.w) - rank(b.w) || a.i - b.i).map(({ w }) => w)
  ]
}

// Shared with the bot, which writes the same lines (Agent.ts).
export { formatUnits, minimumOf } from "@luckout/api"

/** What one tap would swap into the Balance: a held token, what it's worth (when its price is known), and whether that's enough. */
export interface Tap {
  readonly held: HeldToken
  /** "12.5" */
  readonly amount: string
  readonly usd: number | undefined
  /** Worth at least the program's 1 USDC minimum deposit, or of unknown worth (the server then decides). */
  readonly enough: boolean
}

/**
 * The swap-paid tokens at the Deposit Address that this server swaps now (an asset with `swap`), each with its worth
 * at the asset's price.
 */
export const tapsFor = (
  held: ReadonlyArray<HeldToken>,
  assets: ReadonlyArray<Pick<TopUpAsset, "assetId" | "swap" | "price">>
): Array<Tap> =>
  held.flatMap((h) => {
    const asset = assets.find((a) => a.assetId === h.assetId && a.swap)
    if (!asset) return []
    const amount = formatUnits(h.amount, h.decimals)
    const usd = asset.price === undefined ? undefined : Number(amount) * asset.price
    return [{ held: h, amount, usd, enough: usd === undefined || usd >= 1 }]
  })

/** What a card still needs (at least the 1 USDC Top-Up minimum), rounded up to the cent; or nothing. */
const needed = (need: number | undefined) => need ? Math.ceil(Math.max(need, 1_000_000) / 10_000) * 10_000 : undefined

/** A Top-Up's starting amount, in micro-USDC: what a card needs, or $20. */
export const topUpMicro = (need?: number) => needed(need) ?? 20_000_000

/** One row of quick picks: "Exactly …" takes $50's place when a card needs a set amount. */
export const topUpPicks = (need?: number) => {
  const n = needed(need)
  return [
    ...(n ? [{ label: `Exactly $${(n / 1e6).toFixed(2)}`, micro: n }] : []),
    { label: "$10", micro: 10_000_000 },
    { label: "$25", micro: 25_000_000 },
    ...(n ? [] : [{ label: "$50", micro: 50_000_000 }])
  ]
}

/**
 * Why `to` can't take a withdrawal, or undefined: it must look like a Solana address (the server checks it fully), and
 * not be the customer's own Deposit Address, where USDC moves straight back into the Balance.
 */
export const withdrawProblem = (to: string, depositAddress: string | undefined) =>
  !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(to)
    ? "That isn't a Solana address."
    : to === depositAddress
    ? "That's your own Deposit Address."
    : undefined
