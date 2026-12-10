import { loadEnvConfig } from "@next/env"
import createMDX from "@next/mdx"
import type { NextConfig } from "next"

// One `.env` at the repo root for every app.
loadEnvConfig(new URL("../..", import.meta.url).pathname)

// A production build must point at the real API, not fall back to localhost.
if (process.env.VERCEL_ENV === "production" && !process.env.NEXT_PUBLIC_API_URL) {
  throw new Error("NEXT_PUBLIC_API_URL must be set for production builds")
}

// A build for one cluster must never point at another's API: off mainnet, never production's (api.luckout.wtf).
// Staging and production are both on mainnet, each with its own program, API and Privy app (ADR-0015).
const cluster = process.env.NEXT_PUBLIC_SOLANA_CLUSTER ?? "devnet"
if (!["localnet", "devnet", "mainnet"].includes(cluster)) {
  throw new Error(`NEXT_PUBLIC_SOLANA_CLUSTER=${cluster} is none of localnet, devnet, mainnet`)
}
if (cluster !== "mainnet" && URL.parse(process.env.NEXT_PUBLIC_API_URL ?? "")?.hostname === "api.luckout.wtf") {
  throw new Error(`NEXT_PUBLIC_SOLANA_CLUSTER=${cluster}, but NEXT_PUBLIC_API_URL is production's`)
}
// Sign-in falls back to the staging Privy app locally; production must name its own.
if (process.env.VERCEL_ENV === "production" && !process.env.NEXT_PUBLIC_PRIVY_APP_ID) {
  throw new Error("NEXT_PUBLIC_PRIVY_APP_ID must be set for production builds")
}

// The docs (content/docs) are MDX. Turbopack takes plugins by name only.
const withMDX = createMDX({ options: { remarkPlugins: ["remark-gfm"], rehypePlugins: ["rehype-slug"] } })

export default withMDX(
  {
    // No AGENTS.md written into the app by `next dev`.
    agentRules: false,
    transpilePackages: ["@luckout/api"],
    // Types are checked once, before anything deploys: CI's types part runs `pnpm typecheck`, which here is next typegen
    // (the route types) and tsc. The build skips its own pass, about half of Vercel's build time.
    typescript: { ignoreBuildErrors: true },
    // No "X-Powered-By: Next.js": it tells a stranger which framework advisories to try.
    poweredByHeader: false,
    // Pages that are gone, still known to search engines and old messages, land where their content went.
    async redirects() {
      return [
        // The live-numbers page; shared in the README and submissions.
        { source: "/fair", destination: "/docs/fairness", permanent: true },
        // The NEAR-era account setup page.
        { source: "/welcome", destination: "/sign-in", permanent: true },
        // Draw Proofs of NEAR transactions: a NEAR hash is 43 or 44 base58 characters, a Solana signature 86 to 88.
        { source: "/draw/:tx([1-9A-HJ-NP-Za-km-z]{43,44})", destination: "/docs/draw", permanent: true }
      ]
    },
    // No Content-Security-Policy here: proxy.ts sends it. On Vercel a response header is also written onto the
    // request, over the one proxy.ts sets there for Next.js to read its nonce from, and every script lost its nonce.
    async headers() {
      return [{
        source: "/:path*",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=()" }
        ]
      }]
    }
  } satisfies NextConfig
)
