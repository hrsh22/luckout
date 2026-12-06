import assert from "node:assert/strict"
import { test } from "node:test"
import { oauthReturnUrl, recentLinking, safeReturn } from "./sign-in-return.ts"

// After Google or Telegram, the customer lands on /sign-in and is sent on: only ever to a page of this site.

test("only a path on this site is a place to return to; anything else goes to the shop", () => {
  assert.equal(safeReturn("/shop/amazon-in?x=1#top"), "/shop/amazon-in?x=1#top")
  assert.equal(safeReturn("/cart"), "/cart")
  for (const bad of [null, undefined, "", "https://evil.example/", "//evil.example", "/\\evil.example", "shop"]) {
    assert.equal(safeReturn(bad), "/shop", String(bad))
  }
  assert.equal(safeReturn("/sign-in"), "/shop")
  assert.equal(safeReturn("/sign-in?privy_oauth_code=x"), "/shop")
  assert.equal(safeReturn("/sign-ins-and-more"), "/sign-ins-and-more")
})

test("OAuth comes back to /sign-in on an HTTPS site, and to Privy's default locally", () => {
  assert.equal(
    oauthReturnUrl({ protocol: "https:", origin: "https://www.luckout.wtf" }),
    "https://www.luckout.wtf/sign-in"
  )
  assert.equal(oauthReturnUrl({ protocol: "http:", origin: "http://localhost:3000" }), undefined)
})

test("a way being added counts on its return only for a few minutes, and only as written", () => {
  const now = 1_000_000_000
  const note = (kind: unknown, at: unknown) => JSON.stringify({ kind, at })
  assert.equal(recentLinking(note("google_oauth", now - 60_000), now), "google_oauth")
  assert.equal(recentLinking(note("telegram", now - 11 * 60_000), now), undefined)
  assert.equal(recentLinking(note("telegram", now + 60_000), now), undefined)
  for (const bad of [null, "", "{", "null", note(1, now), note("email", "now")]) {
    assert.equal(recentLinking(bad, now), undefined)
  }
})
