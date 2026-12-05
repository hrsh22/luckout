import type { ProgramInfo } from "@luckout/api"
import { api } from "./api.ts"

// The program's public state comes from our server (GET /program), which reads it from Solana every 15 seconds in the
// background, so every visitor shares one read and no RPC key reaches the browser (ADR-0015).

/** The Solana cluster this build talks to: the server's SOLANA_CLUSTER. Only mainnet sells real cards. */
export const cluster: ProgramInfo["cluster"] = process.env.NEXT_PUBLIC_SOLANA_CLUSTER === "mainnet"
  ? "mainnet"
  : process.env.NEXT_PUBLIC_SOLANA_CLUSTER === "localnet"
  ? "localnet"
  : "devnet"

/**
 * USDC on this build's cluster, which every customer transaction is checked against (customer-tx.ts), never the mint
 * GET /program reports. Mainnet's is Circle's, the only one a mainnet program takes. Off mainnet it's a test mint:
 * NEXT_PUBLIC_SOLANA_USDC_MINT, or on devnet the one scripts/solana-devnet.ts made for the devnet program. A local
 * validator makes a new one each time, so a localnet build names it there, or its customers' transactions are refused.
 */
export const USDC_MINT = cluster === "mainnet"
  ? "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
  : process.env.NEXT_PUBLIC_SOLANA_USDC_MINT ||
    (cluster === "devnet" ? "2k5BQxpUq4cQEcveXcaeN2t7vTJJdWHf5LosGexd17uD" : "")

/** Solana Explorer takes every cluster, a local validator too (Solscan doesn't). */
const explorerCluster = cluster === "mainnet"
  ? ""
  : cluster === "devnet"
  ? "?cluster=devnet"
  : `?cluster=custom&customUrl=${encodeURIComponent("http://localhost:8899")}`
export const explorer = (signature: string) => `https://explorer.solana.com/tx/${signature}${explorerCluster}`
export const explorerAccount = (address: string) => `https://explorer.solana.com/address/${address}${explorerCluster}`

/** The program's Game Versions, reserve, Cashback Cap, smallest Lucky Checkout and Live Average figures. Needs no sign-in. */
export const programInfo = (timeout: "10 seconds" | "30 seconds" = "30 seconds") =>
  api((c) => c.program(), undefined, timeout)

export type Stats = ProgramInfo["stats"]

/** Live Average: what lucky buyers paid per 100 of price, across every settled Lucky Buy. */
export const liveAverage = (s: Stats) =>
  s.luckyAmountTotal > 0 ? (s.luckyPaidTotal / s.luckyAmountTotal) * 100 : undefined
