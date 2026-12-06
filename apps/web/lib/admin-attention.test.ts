import type { AdminOverview } from "@luckout/api"
import assert from "node:assert/strict"
import { test } from "node:test"
import { attention, needsYouCount } from "./admin-attention.ts"

type Undelivered = AdminOverview["undelivered"][number]

/** A healthy overview: nothing low, nothing near a limit, nothing waiting. */
const healthy = (): AdminOverview =>
  ({
    cluster: "mainnet",
    program: {
      id: "P",
      owner: "O",
      operator: "Op",
      usdcMint: "M",
      vault: "V",
      payWallet: "PW",
      paused: false
    },
    salesStopped: false,
    reserve: {
      free: 20_000_000,
      locked: 0,
      proceeds: 0,
      maxCashback: 4_000_000,
      cashbackCap: { fixed: 50_000_000, reserveBps: 2_000 },
      minLuckyCheckout: 500_000,
      held: 21_000_000,
      customers: 1_000_000
    },
    repay: { dailyCap: 500_000_000, repaidToday: 0, advanced: 0, refundsPending: 0 },
    stats: { luckySettled: 0, luckyAmountTotal: 0, luckyPaidTotal: 0 },
    keys: [
      {
        role: "feePayer",
        address: "F",
        balance: "82000000",
        alertBelow: "25000000",
        withdrawable: "72000000"
      },
      { role: "payWallet", address: "W", balance: "50000000", alertBelow: "5000000", withdrawable: "50000000" }
    ],
    purchases: { today: 2, deliveredToday: 2, attention: [], attentionTotal: 0 },
    checkout: {
      guest: true,
      emails: 2,
      connected: 0,
      limits: { orders: 15, daily: 500_000_000, monthly: 1_000_000_000 },
      busiest: { orders: 2, daily: 1_120_000, monthly: 3_370_000 }
    },
    paying: {
      daily: 1_120_000,
      monthly: 3_370_000,
      limits: { daily: 10_000_000_000, monthly: 50_000_000_000 }
    },
    undelivered: []
  }) as unknown as AdminOverview

const card = (o: Partial<Undelivered>): Undelivered =>
  ({
    purchaseId: "p",
    checkoutId: "c",
    accountId: "a",
    voucherName: "Card",
    value: "50",
    invoiceId: "inv",
    payTx: "tx",
    amount: 1_000_000,
    advance: 0,
    refund: "paid",
    bitrefillRefunded: "yes",
    overdue: false,
    ...o
  }) as Undelivered

const ids = (o: AdminOverview) => attention(o).map((i) => i.id)

test("a healthy overview needs nothing", () => {
  assert.deepEqual(attention(healthy()), [])
  assert.equal(needsYouCount(healthy()), 0)
})

test("a key under its alert line is listed with its Fund sheet, and says both amounts", () => {
  const o = healthy()
  ;(o.keys as Array<AdminOverview["keys"][number]>)[1] = { ...o.keys[1]!, balance: "510000" }
  const [item] = attention(o)
  assert.deepEqual(item?.action, { kind: "fund", role: "payWallet" })
  assert.equal(item?.text, "The Pay Wallet float is $0.51, under its $5.00 line.")

  ;(o.keys as Array<AdminOverview["keys"][number]>)[0] = { ...o.keys[0]!, balance: "20000000" }
  assert.equal(attention(o)[0]?.text, "The fee payer has 0.02 SOL, under its 0.025 SOL line.")
})

test("the worst comes first: a Vault short of what it owes, then an overdue refund, before anything low", () => {
  const o = healthy() as { -readonly [K in keyof AdminOverview]: AdminOverview[K] }
  o.reserve = { ...o.reserve, customers: -1 }
  o.undelivered = [card({ overdue: true, checkoutId: "x" }), card({ overdue: true, checkoutId: "x" })]
  ;(o.keys as Array<AdminOverview["keys"][number]>)[0] = { ...o.keys[0]!, balance: "1" }
  assert.deepEqual(ids(o), ["vault-short", "refund-overdue", "low-feePayer"])
  assert.match(attention(o)[1]!.text, /1 invoice\./, "two cards on one invoice are one invoice")
})

test("a claimed refund isn't overdue, and one matched only by amount asks for a check", () => {
  const o = healthy() as { -readonly [K in keyof AdminOverview]: AdminOverview[K] }
  o.undelivered = [card({ overdue: true, claimed: { tx: "t", at: "", by: "server", unsure: true } })]
  assert.deepEqual(ids(o), ["refund-unsure"])
})

test("limits list at 80%, not before", () => {
  const o = healthy() as { -readonly [K in keyof AdminOverview]: AdminOverview[K] }
  o.repay = { ...o.repay, repaidToday: 399_000_000 }
  o.checkout = { ...o.checkout, busiest: { ...o.checkout.busiest, orders: 11 } }
  assert.deepEqual(ids(o), [])
  o.repay = { ...o.repay, repaidToday: 400_000_000 }
  o.checkout = { ...o.checkout, busiest: { ...o.checkout.busiest, orders: 12 } }
  o.paying = { ...o.paying, monthly: 40_000_000_000 }
  assert.deepEqual(ids(o), ["repay-near", "paying-monthly", "busiest-email"])
  assert.equal(attention(o).at(-1)!.text, "The busiest Checkout Email is near Bitrefill's limit: 12 of 15 cards today.")
})

test("a $0 repay cap is listed on its own, not as near it", () => {
  const o = healthy() as { -readonly [K in keyof AdminOverview]: AdminOverview[K] }
  o.repay = { ...o.repay, dailyCap: 0 }
  assert.deepEqual(ids(o), ["repay-zero"])
})

test("refunds owed point at funding the Pay Wallet, and purchases that need a look count toward the badge", () => {
  const o = healthy() as { -readonly [K in keyof AdminOverview]: AdminOverview[K] }
  o.repay = { ...o.repay, refundsPending: 2_000_000 }
  o.purchases = { ...o.purchases, attentionTotal: 3 }
  assert.deepEqual(attention(o)[0]?.action, { kind: "fund", role: "payWallet" })
  assert.equal(needsYouCount(o), 4)
})
