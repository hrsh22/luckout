import assert from "node:assert/strict"
import { test } from "node:test"
import type { Purchase } from "@luckout/api"
import { firstShelf, onShelf, shelfCounts } from "./used.ts"

const p = (id: string, status: Purchase["status"], usedAt?: string) =>
  ({ id, status, ...(usedAt ? { usedAt } : {}) }) as unknown as Purchase
const ids = (xs: ReadonlyArray<Purchase>) => xs.map((x) => x.id)

test("unused holds the cards still to use and those on their way; used holds the marked ones; all holds everything", () => {
  const list = [
    p("new", "pending"),
    p("fresh", "delivered"),
    p("done", "delivered", "2026-11-20T10:00:00Z"),
    p("refunded", "failed"),
    p("cancelled", "rejected"),
    p("ready", "waiting")
  ]
  const on = (shelf: "unused" | "used" | "all") => ids(list.filter((x) => onShelf(x, shelf)))
  assert.deepEqual(on("unused"), ["new", "fresh", "ready"], "newest first, refunded and unbought left out")
  assert.deepEqual(on("used"), ["done"])
  assert.deepEqual(on("all"), ids(list))
  assert.deepEqual(shelfCounts(list), { unused: 3, used: 1, all: 6 })
  assert.equal(firstShelf(shelfCounts(list)), "unused")
  assert.equal(
    firstShelf(shelfCounts([p("done", "delivered", "2026-11-20T10:00:00Z"), p("refunded", "failed")])),
    "all",
    "nothing left to use: everything, not an empty shelf"
  )
  assert.equal(firstShelf(shelfCounts([])), "all")
})
