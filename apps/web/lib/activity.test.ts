import type { Activity, Purchase } from "@luckout/api"
import assert from "node:assert/strict"
import { test } from "node:test"
import { changes, dayLabel, news } from "./activity.ts"

const at = (minute: number) => new Date(Date.UTC(2026, 11, 2, 12, minute)).toISOString()
const card = (o: Partial<Purchase>) =>
  ({
    id: "c",
    voucherName: "Swiggy",
    value: "500",
    currency: "INR",
    status: "delivered",
    referencePrice: 5_700_000,
    maxPrice: 5_700_000,
    createdAt: at(0),
    ...o
  }) as Purchase

test("what changed while the customer was away: a failed card and where its money is, cashback, a deposit; nothing they did", () => {
  const items: Array<Activity> = [
    { kind: "deposit", at: at(9), id: "d", amount: 25_000_000 },
    { kind: "withdrawal", at: at(8), id: "w", amount: 5_000_000, fee: 0 },
    {
      kind: "card",
      at: at(7),
      purchase: card({ id: "pending", status: "failed", updatedAt: at(7), refund: { amount: 60_000 } })
    },
    { kind: "card", at: at(6), purchase: card({ id: "back", status: "failed", updatedAt: at(6) }) },
    { kind: "cashback", at: at(5), purchase: card({ id: "lucky", draw: { cashback: 2_280_000 } as Purchase["draw"] }) },
    { kind: "card", at: at(5), purchase: card({ id: "lucky", updatedAt: at(5) }) },
    { kind: "deposit", at: at(1), id: "old", amount: 1_000_000 }
  ]
  assert.deepEqual(news(items, at(2), "wallet").map((n) => n.text), [
    "$25.00 arrived in your balance.",
    "$2.28 cashback from your Swiggy 500 INR's Draw."
  ], "the Wallet's: money that came in")
  assert.deepEqual(news(items, at(2), "purchases").map((n) => n.text), [
    "Your Swiggy 500 INR couldn't be delivered. $5.64 is back in your balance; the last $0.06 is on its way.",
    "Your Swiggy 500 INR couldn't be delivered. The full amount is back in your balance."
  ], "Purchases': cards that couldn't be delivered")
  assert.deepEqual(news(items, undefined, "wallet"), [], "nothing before they've first looked")
  // The last part of a refund landing later moves the card on: it's news again, with the money all back.
  const later = card({
    id: "pending",
    status: "failed",
    createdAt: at(0),
    updatedAt: at(30),
    refund: { amount: 60_000, paidAt: at(30) }
  })
  assert.deepEqual(news([{ kind: "card", at: at(0), purchase: later }], at(10), "purchases").map((n) => n.text), [
    "Your Swiggy 500 INR couldn't be delivered. The full amount is back in your balance."
  ])
})

test("toasts: a card seen going from on its way to delivered or failed, and new cashback; nothing on a first sight", () => {
  const before: Array<Activity> = [
    { kind: "card", at: at(1), purchase: card({ id: "a", status: "pending" }) },
    { kind: "card", at: at(2), purchase: card({ id: "b", status: "waiting" }) },
    { kind: "card", at: at(3), purchase: card({ id: "c", status: "delivered" }) }
  ]
  const after: Array<Activity> = [
    { kind: "cashback", at: at(9), purchase: card({ id: "c", draw: { cashback: 1_000_000 } as Purchase["draw"] }) },
    { kind: "card", at: at(8), purchase: card({ id: "new", status: "delivered" }) },
    { kind: "card", at: at(1), purchase: card({ id: "a", status: "delivered" }) },
    { kind: "card", at: at(2), purchase: card({ id: "b", status: "failed" }) },
    { kind: "card", at: at(3), purchase: card({ id: "c", status: "delivered" }) }
  ]
  assert.deepEqual(changes(before, after).map((c) => `${c.kind} ${c.purchase.id}`), [
    "cashback c",
    "delivered a",
    "failed b"
  ])
  assert.deepEqual(changes(after, after), [], "the same page twice: nothing")
})

test("Activity days read Today, Yesterday, then a date, with the year only when it isn't this one", () => {
  const now = new Date(2026, 11, 2, 9, 0)
  assert.equal(dayLabel(new Date(2026, 11, 2, 0, 5).toISOString(), now), "Today")
  assert.equal(dayLabel(new Date(2026, 11, 1, 23, 59).toISOString(), now), "Yesterday")
  assert.equal(dayLabel(new Date(2026, 10, 28, 12).toISOString(), now), "28 Nov")
  assert.equal(dayLabel(new Date(2025, 10, 28, 12).toISOString(), now), "28 Nov 2025")
})
