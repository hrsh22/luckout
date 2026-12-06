// What the admin's Overview lists under "Needs you", worked out from the overview alone. Only types and lib/format, so
// `node --test` can load it.

import type { AdminOverview } from "@luckout/api"
import { usd } from "./format.ts"

/** Share of a limit at which its bar turns amber and the Overview lists it (the Monitor warns at 80% of the repay cap too). */
export const NEAR_LIMIT = 0.8

export type KeyRole = "feePayer" | "payWallet"

/** An item's button: the Fund sheet for one of our keys, which the Overview opens itself, or a place in the panel. */
export type AttentionAction =
  | { readonly kind: "fund"; readonly role: KeyRole }
  | { readonly kind: "link"; readonly href: string; readonly label: string }

export interface AttentionItem {
  readonly id: string
  readonly tone: "bad" | "warn"
  readonly text: string
  readonly action?: AttentionAction
}

/** lamports → "0.0512 SOL" */
export const solText = (lamports: string | number) =>
  `${(Number(lamports) / 1e9).toLocaleString("en-US", { maximumFractionDigits: 4 })} SOL`

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
const near = (used: number, cap: number) => cap > 0 && used >= cap * NEAR_LIMIT

/**
 * Everything on the overview that needs an admin, worst first. Purchases that need a look aren't here: the Overview
 * lists those itself, and `needsYouCount` adds them.
 */
export function attention(o: AdminOverview): ReadonlyArray<AttentionItem> {
  const items: Array<AttentionItem> = []
  const money = { kind: "link", href: "/admin/money", label: "Open Money" } as const
  const limits = { kind: "link", href: "/admin/money#limits", label: "See limits" } as const
  const undelivered = { kind: "link", href: "/admin/money#undelivered", label: "Review" } as const

  if (o.reserve.customers < 0) {
    items.push({
      id: "vault-short",
      tone: "bad",
      text: `The Vault holds ${usd(o.reserve.held)}, less than the reserve and Proceeds. Pause and investigate now.`,
      action: money
    })
  }

  const invoices = [...Map.groupBy(o.undelivered, (c) => c.checkoutId).values()].map((g) => g[0]!)
  const overdue = invoices.filter((c) => c.overdue && !c.claimed).length
  if (overdue > 0) {
    items.push({
      id: "refund-overdue",
      tone: "bad",
      text: `Bitrefill's refund is overdue on ${plural(overdue, "invoice")}. Ask Bitrefill support.`,
      action: undelivered
    })
  }

  if (o.repay.dailyCap === 0) {
    items.push({
      id: "repay-zero",
      tone: "bad",
      text: "The daily repay cap is $0: the Pay Wallet is never repaid or advanced.",
      action: { kind: "link", href: "/admin/money#repay", label: "Change the cap" }
    })
  }

  for (const k of o.keys) {
    if (BigInt(k.balance) >= BigInt(k.alertBelow)) continue
    items.push(
      k.role === "feePayer"
        ? {
          id: "low-feePayer",
          tone: "warn",
          text: `The fee payer has ${solText(k.balance)}, under its ${solText(k.alertBelow)} line.`,
          action: { kind: "fund", role: "feePayer" }
        }
        : {
          id: "low-payWallet",
          tone: "warn",
          text: `The Pay Wallet float is ${usd(k.balance)}, under its ${usd(k.alertBelow)} line.`,
          action: { kind: "fund", role: "payWallet" }
        }
    )
  }

  if (o.repay.refundsPending > 0) {
    items.push({
      id: "refunds-owed",
      tone: "warn",
      text: `The Pay Wallet owes customers ${usd(o.repay.refundsPending)} in refunds.`,
      action: { kind: "fund", role: "payWallet" }
    })
  }

  const unsure = invoices.filter((c) => c.claimed?.unsure).length
  if (unsure > 0) {
    items.push({
      id: "refund-unsure",
      tone: "warn",
      text: `${plural(unsure, "refund")} matched only by amount. Check ${
        unsure === 1 ? "it's" : "they're"
      } Bitrefill's.`,
      action: undelivered
    })
  }

  if (o.repay.dailyCap > 0 && near(o.repay.repaidToday, o.repay.dailyCap)) {
    items.push({
      id: "repay-near",
      tone: "warn",
      text: `Repaid and advanced today: ${usd(o.repay.repaidToday)} of the ${usd(o.repay.dailyCap)} cap.`,
      action: { kind: "link", href: "/admin/money#repay", label: "Change the cap" }
    })
  }

  const p = o.paying
  if (near(p.daily, p.limits.daily)) {
    items.push({
      id: "paying-daily",
      tone: "warn",
      text: `Our paying address used ${usd(p.daily)} of Bitrefill's ${usd(p.limits.daily)} in 24 hours.`,
      action: limits
    })
  }
  if (near(p.monthly, p.limits.monthly)) {
    items.push({
      id: "paying-monthly",
      tone: "warn",
      text: `Our paying address used ${usd(p.monthly)} of Bitrefill's ${usd(p.limits.monthly)} in 30 days.`,
      action: limits
    })
  }

  const c = o.checkout
  const busiest = [
    near(c.busiest.orders, c.limits.orders) && `${c.busiest.orders} of ${c.limits.orders} cards today`,
    near(c.busiest.daily, c.limits.daily) && `${usd(c.busiest.daily)} of ${usd(c.limits.daily)} today`,
    near(c.busiest.monthly, c.limits.monthly) && `${usd(c.busiest.monthly)} of ${usd(c.limits.monthly)} in 30 days`
  ].filter((x) => x !== false)
  if (busiest.length > 0) {
    items.push({
      id: "busiest-email",
      tone: "warn",
      text: `The busiest Checkout Email is near Bitrefill's limit: ${busiest.join(", ")}.`,
      action: limits
    })
  }

  return items
}

/** The sidebar's count on Overview: every item above, and every purchase that needs a look. */
export const needsYouCount = (o: AdminOverview) => attention(o).length + o.purchases.attentionTotal
