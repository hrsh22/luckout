import { type NextRequest, NextResponse } from "next/server"
import { contentSecurityPolicy, reportingEndpoints } from "./lib/csp.ts"

/**
 * Report-only while staging walks every flow under it; enforced once nothing it reports is ours. Meanwhile no policy
 * is enforced (X-Frame-Options, in next.config.ts, still stops framing): on Vercel a response's
 * Content-Security-Policy is also written onto the request, so an enforced policy without this nonce would hide it
 * from Next.js, and its scripts would go without one.
 */
const ENFORCE = false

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
    preview: process.env.VERCEL_ENV === "preview"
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
