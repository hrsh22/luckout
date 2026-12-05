import { type NextRequest, NextResponse } from "next/server"
import { contentSecurityPolicy, privyAppOrigin, reportingEndpoints } from "./lib/csp.ts"

/**
 * Enforced since staging walked every flow under it report-only (sign-in by email, Telegram and wallet, Add funds,
 * Withdraw, signing by both kinds of wallet, cart, Settings, Admin, docs) and reported nothing of ours. Set it false to
 * go back to report-only; then send no other Content-Security-Policy: on Vercel a response's is also written onto the
 * request, and one without this nonce would hide it from Next.js, whose scripts would go without one.
 */
const ENFORCE = true

/**
 * A fresh nonce for every page view (lib/csp.ts). Next.js reads it from the request's Content-Security-Policy and puts
 * it on its own scripts; the root layout reads `x-nonce` for ours. Every page is rendered per request because of it.
 */
export function proxy(request: NextRequest) {
  const nonce = btoa(crypto.randomUUID())
  const api = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8787"
  const policy = contentSecurityPolicy({
    nonce,
    api,
    cluster: process.env.NEXT_PUBLIC_SOLANA_CLUSTER ?? "devnet",
    dev: process.env.NODE_ENV === "development",
    preview: process.env.VERCEL_ENV === "preview",
    // Not lib/site.ts: it brings the API client into every request's proxy.
    privyApp: process.env.VERCEL_ENV === "production"
      ? privyAppOrigin(process.env.NEXT_PUBLIC_SITE_URL || "https://www.luckout.wtf")
      : undefined
  })
  const headers = new Headers(request.headers)
  headers.set("x-nonce", nonce)
  headers.set("content-security-policy", policy)
  const response = NextResponse.next({ request: { headers } })
  response.headers.set(ENFORCE ? "content-security-policy" : "content-security-policy-report-only", policy)
  response.headers.set("reporting-endpoints", reportingEndpoints(api))
  return response
}

export const config = {
  matcher: [{
    // Pages only: not built assets, images or files from public/, which run no script.
    source: "/((?!_next/static|_next/image|favicon.ico|icon.png|apple-icon.png|logo.png|crypto/|fonts/).*)",
    // A <Link> prefetch only fetches data; the page it leads to gets its own nonce.
    missing: [{ type: "header", key: "next-router-prefetch" }, { type: "header", key: "purpose", value: "prefetch" }]
  }]
}
