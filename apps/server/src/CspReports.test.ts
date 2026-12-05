import assert from "node:assert/strict"
import { test } from "node:test"
import { kindOf, ours, violations } from "./CspReports.ts"

// Browsers send violations in two formats; both must read the same, and never keep a path's query.

test("report-uri's format and the Reporting API's read the same, without queries or paths of blocked URLs", () => {
  const legacy = violations({
    "csp-report": {
      "document-uri": "https://www.luckout.wtf/settings?code=secret",
      "effective-directive": "script-src-elem",
      "blocked-uri": "https://evil.example/x.js?k=1",
      "source-file": "https://www.luckout.wtf/_next/static/chunk.js"
    }
  })
  const modern = violations([
    {
      type: "csp-violation",
      body: {
        documentURL: "https://www.luckout.wtf/settings?code=secret",
        effectiveDirective: "script-src-elem",
        blockedURL: "https://evil.example/x.js?k=1",
        sourceFile: "https://www.luckout.wtf/_next/static/chunk.js"
      }
    },
    { type: "deprecation", body: {} }
  ])
  const expected = {
    directive: "script-src-elem",
    blocked: "https://evil.example",
    page: "/settings",
    source: "https://www.luckout.wtf"
  }
  assert.deepEqual(legacy, [expected])
  assert.deepEqual(modern, [expected])
})

test("inline and eval are kept as keywords; garbage reads as nothing", () => {
  const [v] = violations({ "csp-report": { "violated-directive": "script-src 'self'", "blocked-uri": "inline" } })
  assert.equal(v!.directive, "script-src")
  assert.equal(v!.blocked, "inline")
  assert.equal(kindOf(v!), "script-src inline")
  assert.deepEqual(violations("nope"), [])
  assert.deepEqual(violations({ other: 1 }), [])
  assert.deepEqual(violations([1, null, { type: "csp-violation" }]), [])
})

// Extensions inject into every page; reporting them would bury real attempts.

test("what an extension did isn't ours; a report with no directive isn't either", () => {
  const read = (r: Record<string, string>) => violations({ "csp-report": r })[0]!
  assert.equal(
    ours(read({ "effective-directive": "script-src-elem", "blocked-uri": "chrome-extension://abc/x.js" })),
    false
  )
  assert.equal(
    ours(
      read({ "effective-directive": "style-src-elem", "blocked-uri": "inline", "source-file": "moz-extension://x" })
    ),
    false
  )
  assert.equal(ours(read({ "blocked-uri": "https://evil.example/x.js" })), false)
  assert.equal(ours(read({ "effective-directive": "connect-src", "blocked-uri": "https://evil.example/" })), true)
})
