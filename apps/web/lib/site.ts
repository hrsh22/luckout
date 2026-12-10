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
 * A Draw of each program (ADR-0015), drawn from MagicBlock (ADR-0017): a Lite card of our own test account whose
 * Cashback brought it under the card's price. A Draw Proof is read from the program's own server, so each site shows its
 * own program's Draw, as `/draw/<finish_draw signature>?checkout=<address>&card=<n>`.
 */
const EXAMPLE_DRAWS: Record<string, string> = {
  // Production, 2026-12-06.
  GCeZ67ann5G1hzNijYtqFiHyAJ4dJy2mwFA6g2eQfssr:
    "/draw/bjVjt5U2qnSgnEAkM1JzatHYKUsDHgCTjS7MbjCKXY8MLsdqN9257r4VzEAvDWxWaowQDxKNqxhSmDFYSHY5Ukf?checkout=F3MaYxMF455pMAhFJwwGGfiZ5dHRKyizvDK9sM4Bkogp&card=0",
  // Staging, 2026-12-05.
  FM2mRU3R8jtCArHTK4fYiSseDmR9vjhJfPa9D5A2sv3F:
    "/draw/7g6VzAaTwZbKdgJ6pZJjpR1HthWqD2VWHfoiYHNQdU5gfSW3MWzPjK3ScWT8BxvKAerigRwJkmzGpCX4vsoE4HR?checkout=UqNsSx2taEcRU5w2JnEnWj1kYLY3NqPq6nD4ArWmMe3&card=0"
}

/**
 * The Draw Proof linked from the landing page, the docs and the footer: this build's program's (EXAMPLE_DRAWS), and
 * none, so no link, for a program without one. Not lib/owner-tx.ts's PROGRAM_ID, which brings @solana/kit with it.
 */
export const EXAMPLE_DRAW_HREF: string | undefined = EXAMPLE_DRAWS[process.env.NEXT_PUBLIC_SOLANA_PROGRAM_ID ?? ""]
