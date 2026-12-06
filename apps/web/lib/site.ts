import { cluster } from "./chain.ts"

/**
 * Our public URL: shared Draw Proof links and Win Cards point here, not at *.vercel.app. Each Vercel
 * environment sets it (www.luckout.wtf for mainnet, testnet.luckout.wtf for testnet).
 */
export const siteUrl = process.env.NEXT_PUBLIC_SITE_URL
  ? process.env.NEXT_PUBLIC_SITE_URL
  : process.env.VERCEL_ENV === "production"
  ? "https://www.luckout.wtf"
  : process.env.VERCEL_URL
  ? `https://${process.env.VERCEL_URL}`
  : "http://localhost:3000"

/** Off mainnet only Bitrefill's test cards are sold. */
export const testnet = cluster !== "mainnet"

/**
 * A Draw Proof to show, linked from the landing page, the docs and the footer, where this build's program has one. The
 * Draws drawn from ORAO no longer read as Draws (ADR-0017), so the links stay hidden until the first one drawn from
 * MagicBlock; then put it here, as `/draw/<finish_draw signature>?checkout=<address>&card=<n>`, for its cluster.
 */
export const EXAMPLE_DRAW_HREF: string | undefined = undefined
