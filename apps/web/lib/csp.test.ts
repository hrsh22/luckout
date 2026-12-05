import assert from "node:assert/strict"
import { test } from "node:test"
import { contentSecurityPolicy, privyAppOrigin, reportingEndpoints } from "./csp.ts"

const directives = (policy: string) =>
  new Map(
    policy.split("; ").map((d) => {
      const [name, ...values] = d.split(" ")
      return [name!, values] as const
    })
  )

const production = { nonce: "abc123", api: "https://api.luckout.wtf/", cluster: "mainnet", dev: false, preview: false }

// A script injected into a page must not run: only this view's nonce, and what a nonced script loads.

test("scripts need the nonce; nothing inline or eval'd runs in production", () => {
  const d = directives(contentSecurityPolicy(production))
  const scripts = d.get("script-src")!
  assert.ok(scripts.includes("'nonce-abc123'"))
  assert.ok(scripts.includes("'strict-dynamic'"))
  assert.ok(!scripts.includes("'unsafe-inline'"))
  assert.ok(!scripts.includes("'unsafe-eval'"))
  assert.deepEqual(d.get("object-src"), ["'none'"])
  assert.deepEqual(d.get("frame-ancestors"), ["'none'"])
  assert.deepEqual(d.get("base-uri"), ["'self'"])
  assert.ok(d.has("upgrade-insecure-requests"))
})

test("calls go to our API, Privy and WalletConnect only; violations are reported to our API", () => {
  const d = directives(contentSecurityPolicy(production))
  const connect = d.get("connect-src")!
  assert.ok(connect.includes("https://api.luckout.wtf"))
  assert.ok(connect.includes("https://auth.privy.io"))
  assert.ok(connect.includes("https://api.mainnet-beta.solana.com"))
  assert.ok(!connect.includes("https://vercel.live"))
  assert.deepEqual(d.get("report-uri"), ["https://api.luckout.wtf/csp-report"])
  assert.deepEqual(d.get("report-to"), ["csp"])
  assert.equal(reportingEndpoints("https://api.luckout.wtf/"), `csp="https://api.luckout.wtf/csp-report"`)
})

test("Vercel's toolbar only on previews; eval and the dev socket only under next dev", () => {
  const preview = directives(contentSecurityPolicy({ ...production, preview: true }))
  assert.ok(preview.get("script-src")!.includes("https://vercel.live"))
  assert.ok(preview.get("frame-src")!.includes("https://vercel.live"))
  const dev = directives(contentSecurityPolicy({ ...production, dev: true, api: "http://localhost:8787" }))
  assert.ok(dev.get("script-src")!.includes("'unsafe-eval'"))
  assert.ok(dev.get("connect-src")!.includes("ws:"))
  assert.ok(!dev.has("upgrade-insecure-requests"))
})

test("in production Privy also answers on our own domain, for its HttpOnly cookies", () => {
  assert.equal(privyAppOrigin("https://www.luckout.wtf"), "https://privy.luckout.wtf")
  const d = directives(contentSecurityPolicy({ ...production, privyApp: privyAppOrigin("https://www.luckout.wtf") }))
  for (const name of ["connect-src", "frame-src", "child-src"]) {
    assert.ok(d.get(name)!.includes("https://privy.luckout.wtf"), name)
    assert.ok(d.get(name)!.includes("https://auth.privy.io"), name)
  }
  assert.ok(!contentSecurityPolicy(production).includes("privy.luckout.wtf"))
})

test("next.config.ts sets no Content-Security-Policy, which on Vercel would replace proxy.ts's on the request", async () => {
  const { readFileSync } = await import("node:fs")
  const config = readFileSync(new URL("../next.config.ts", import.meta.url), "utf8")
  assert.doesNotMatch(config, /key:\s*"Content-Security-Policy/i)
})

test("images: ours, Bitrefill's product logos and the wallet logos in Privy's window", () => {
  const images = directives(contentSecurityPolicy(production)).get("img-src")!
  for (const host of ["'self'", "https://www.bitrefill.com", "https://explorer-api.walletconnect.com"]) {
    assert.ok(images.includes(host), host)
  }
})
