import assert from "node:assert/strict"
import { createServer } from "node:http"
import { after, test } from "node:test"
import type { Purchase } from "@luckout/api"
import { AtomRegistry } from "effect/reactivity"

// A stand-in for our server: /health answers 204 and counts its callers.
let hits = 0
const server = createServer((_req, res) => {
  hits++
  res.writeHead(204).end()
})
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
const { port } = server.address() as { port: number }
process.env.NEXT_PUBLIC_API_URL = `http://127.0.0.1:${port}`
after(() => server.close())

// A tab that can be hidden and shown again.
let visibility = "visible"
const listeners = new Set<() => void>()
Object.assign(globalThis, {
  document: {
    get visibilityState() {
      return visibility
    },
    addEventListener: (_: string, f: () => void) => listeners.add(f),
    removeEventListener: (_: string, f: () => void) => listeners.delete(f)
  }
})
const show = (v: "visible" | "hidden") => {
  visibility = v
  listeners.forEach((f) => f())
}

const { invalidate } = await import("./api.ts")
const { read, stamp, withMarks } = await import("./queries.ts")
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

test("a write that invalidates a read's key reads it again", async () => {
  const r = AtomRegistry.make()
  const health = read((c) => c.health(), { keys: { health: [] } })
  r.mount(health)
  await sleep(100)
  const before = hits
  assert.equal(r.get(health)._tag, "Success")
  await invalidate({ other: [] })
  await sleep(100)
  assert.equal(hits, before, "another key leaves it alone")
  await invalidate({ health: [] })
  await sleep(100)
  assert.equal(hits, before + 1)
  r.dispose()
})

test("a polled read asks again while the tab is visible, waits while it's hidden, and catches up on return", async () => {
  const r = AtomRegistry.make()
  const health = read((c) => c.health(), { every: () => 60 })
  r.mount(health)
  await sleep(250)
  assert.ok(hits >= 3, `polled ${hits} times`)
  show("hidden")
  await sleep(100)
  const hidden = hits
  await sleep(200)
  assert.equal(hits, hidden, "no reads while hidden")
  show("visible")
  await sleep(50)
  assert.ok(hits > hidden, "read again on coming back")
  r.dispose()
})

test("a card marked used here beats a read that started before the mark, and loses to one that started after", () => {
  const card = (usedAt?: string) =>
    ({ id: "a", status: "delivered", ...(usedAt ? { usedAt } : {}) }) as unknown as Purchase
  // The server answered the mark at 2000.
  const marks = new Map([["a", { p: card("2026-11-29T10:00:00Z"), at: 2000 }]])
  const before = card()
  stamp(1500, [before], before)
  assert.equal(withMarks(marks)(before).usedAt, "2026-11-29T10:00:00Z", "the mark wins over a read started at 1500")
  const later = card()
  stamp(3000, [later], later)
  assert.equal(withMarks(marks)(later).usedAt, undefined, "a read started at 3000 wins over the mark")
  assert.equal(withMarks(new Map())(before), before, "no mark, no change")
})
