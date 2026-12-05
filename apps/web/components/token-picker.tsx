"use client"

import type { TopUpAsset } from "@luckout/api"

// Icons are self-hosted SVGs in /public/crypto, from @web3icons/core (MIT): one per token, and a small
// badge per chain. wNEAR shares NEAR's.
const TOKENS = new Set(["usdc", "usdt", "eth", "btc", "sol", "near"])
const CHAINS = new Set(["base", "eth", "arb", "pol", "bsc", "sol", "btc", "near"])
/** The chains Top-Ups come from, as the page names them. */
const CHAIN_NAMES: Record<string, string> = {
  eth: "Ethereum",
  arb: "Arbitrum",
  base: "Base",
  pol: "Polygon",
  bsc: "BNB Chain",
  sol: "Solana",
  btc: "Bitcoin",
  near: "NEAR",
  tron: "Tron"
}

export const chainLabel = (chain: string) => CHAIN_NAMES[chain] ?? chain
/** The chain's small logo, where there is one. */
export const chainIcon = (chain: string) => CHAINS.has(chain) ? `/crypto/chain-${chain}.svg` : undefined
const tokenIcon = (symbol: string) => {
  const k = symbol.toLowerCase().replace(/^wnear$/, "near")
  return TOKENS.has(k) ? `/crypto/${k}.svg` : undefined
}

/** Stablecoins first; then each token from the chains cheapest to send from. */
const SYMBOLS = ["USDC", "USDT", "ETH", "BTC", "SOL", "wNEAR"]
const CHAIN_ORDER = ["base", "arb", "pol", "bsc", "tron", "sol", "eth", "btc", "near"]
const rank = (order: ReadonlyArray<string>, v: string) => order.includes(v) ? order.indexOf(v) : order.length
export const sortAssets = (assets: ReadonlyArray<TopUpAsset>) =>
  [...assets].sort((a, b) =>
    rank(SYMBOLS, a.symbol) - rank(SYMBOLS, b.symbol) || rank(CHAIN_ORDER, a.chain) - rank(CHAIN_ORDER, b.chain)
  )

/** The token's logo with its chain as a small badge, so "USDC on Base" reads at a glance. */
export function TokenMark({ symbol, chain, size = 32 }: { symbol: string; chain: string; size?: number }) {
  const icon = tokenIcon(symbol)
  const badge = CHAINS.has(chain) ? `/crypto/chain-${chain}.svg` : undefined
  return (
    <span className="relative inline-block shrink-0" style={{ width: size, height: size }} aria-hidden="true">
      {icon
        ? <img src={icon} alt="" width={size} height={size} className="rounded-full" />
        : (
          <span className="grid size-full place-items-center rounded-full bg-soft text-xs font-bold">
            {symbol.slice(0, 3)}
          </span>
        )}
      {badge && icon !== `/crypto/${chain}.svg` && (
        <img
          src={badge}
          alt=""
          width={size / 2}
          height={size / 2}
          className="absolute -right-1 -bottom-1 rounded-full bg-white ring-2 ring-white"
        />
      )}
    </span>
  )
}
