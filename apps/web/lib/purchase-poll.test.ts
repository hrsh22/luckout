import assert from "node:assert/strict"
import { test } from "node:test"
import type { Purchase, PurchasePage } from "@luckout/api"
import { purchasePollMs, withNewest } from "./purchase-poll.ts"

test("a purchase is checked until it settles: fast while pending, slower while waiting or stuck", () => {
  const now = Date.parse("2026-11-16T12:00:00Z")
  const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString()
  assert.equal(purchasePollMs({ status: "pending", createdAt: at(0) }, now), 3000)
  assert.equal(purchasePollMs({ status: "waiting", createdAt: at(1) }, now), 5000)
  assert.equal(purchasePollMs({ status: "pending", createdAt: at(16) }, now), 60_000)
  assert.equal(purchasePollMs({ status: "waiting", createdAt: at(16) }, now), 60_000)
  for (const status of ["delivered", "failed", "rejected"] as const) {
    assert.equal(purchasePollMs({ status, createdAt: at(0) }, now), false)
  }
  assert.equal(purchasePollMs(undefined, now), false)
})

test("a delivered Lucky Buy is checked until its Draw is in; a Normal one isn't", () => {
  const now = Date.parse("2026-11-28T12:00:00Z")
  const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString()
  const lucky = { status: "delivered", mode: { lucky: 1 } } as const
  assert.equal(purchasePollMs({ ...lucky, createdAt: at(0) }, now), 3000)
  assert.equal(purchasePollMs({ ...lucky, createdAt: at(16) }, now), 60_000)
  assert.equal(purchasePollMs({ ...lucky, createdAt: at(0), draw: {} as never }, now), false)
  assert.equal(purchasePollMs({ status: "delivered", mode: "normal", createdAt: at(0) }, now), false)
})

test("a failed card whose refund is on its way from the Pay Wallet is checked until the refund lands", () => {
  const now = Date.parse("2026-11-28T12:00:00Z")
  const createdAt = new Date(now - 60 * 60_000).toISOString()
  assert.equal(purchasePollMs({ status: "failed", createdAt, refund: { amount: 7_000_000 } }, now), 30_000)
  assert.equal(
    purchasePollMs({ status: "failed", createdAt, refund: { amount: 7_000_000, paidAt: createdAt } }, now),
    false
  )
})

test("the newest page, read again, updates the list without losing a purchase or breaking the older pages", () => {
  const p = (id: string, status: "pending" | "delivered" = "delivered") => ({ id, status }) as unknown as Purchase
  // Pages of 3: the first ends at "c", the second is older history.
  const older = { items: [p("b"), p("a")] }
  const pages = [{ items: [p("e", "pending"), p("d"), p("c")], next: "c" }, older] as unknown as Array<PurchasePage>
  // Meanwhile "e" was delivered and a new purchase "f" pushed "c" off the newest page.
  const newest = { items: [p("f", "pending"), p("e"), p("d")], next: "d" } as unknown as PurchasePage
  const [first, ...rest] = withNewest(pages, newest)
  assert.deepEqual(first!.items.map((x) => `${x.id}:${x.status}`), [
    "f:pending",
    "e:delivered",
    "d:delivered",
    "c:delivered"
  ])
  assert.equal(first!.next, "c", "the first page still leads to the second")
  assert.equal(rest[0], older, "older pages are history, left as they are")
  assert.deepEqual(withNewest([], newest), [newest])
})
