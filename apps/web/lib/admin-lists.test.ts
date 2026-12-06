import assert from "node:assert/strict"
import { test } from "node:test"
import { heldByAll, purchaseIdIn, stepGroup, timeline } from "./admin-lists.ts"

test("a purchase id pasted into the filter is looked up, whatever its case or spaces; anything else is only a filter", () => {
  assert.equal(purchaseIdIn("  4EA83EEC-1D2B-4C3A-9F00-0123456789AB "), "4ea83eec-1d2b-4c3a-9f00-0123456789ab")
  assert.equal(purchaseIdIn("4ea83eec"), undefined, "the start of an id only filters what is loaded")
  assert.equal(purchaseIdIn("7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU"), undefined, "an account id only filters")
  assert.equal(purchaseIdIn(""), undefined)
})

test("the total held is a floor, and says so, when Solana didn't answer for a customer", () => {
  assert.deepEqual(heldByAll([{ balance: 120_000_000 }, { balance: 0 }]), { micro: 120_000_000, partial: false })
  assert.deepEqual(heldByAll([{ balance: 120_000_000 }, {}]), { micro: 120_000_000, partial: true })
  assert.deepEqual(heldByAll([]), { micro: 0, partial: false })
})

test("a purchase's timeline puts our times and Bitrefill's in order, in seconds after it was created, leaving out what's missing", () => {
  const createdAt = "2026-12-01T10:00:00.000Z"
  assert.equal(
    timeline({
      createdAt,
      paidAt: "2026-12-01T10:00:04.200Z",
      bitrefillTimes: {
        created: "2026-12-01T10:00:00.800Z",
        detected: "2026-12-01T10:00:06.000Z",
        delivered: "2026-12-01T10:00:06.250Z"
      }
    }),
    "Bitrefill invoice 0.8 s · we paid 4.2 s · Bitrefill saw it 6.0 s · delivered 6.3 s"
  )
  assert.equal(timeline({ createdAt }), "")
})

test("every step lands in one status chip: only settled, stuck, failed and rejected aren't in progress", () => {
  assert.equal(stepGroup("settled"), "settled")
  assert.equal(stepGroup("stuck"), "stuck")
  assert.equal(stepGroup("failed"), "failed")
  assert.equal(stepGroup("rejected"), "failed")
  for (const s of ["waiting", "admit", "ordering", "restock", "pay", "delivery", "confirm", "fail", "drawing"]) {
    assert.equal(stepGroup(s), "open", s)
  }
})
