import type { Activity, ActivityPage, Purchase, SeenPart } from "@luckout/api"
import { usd } from "./format.ts"

/** What a card took from the Balance: the price it was admitted at. */
export const debit = (p: Purchase) => p.maxPrice ?? p.referencePrice

/** "Swiggy 500 INR" */
export const cardName = (p: Purchase) => `${p.voucherName} ${p.currency ? `${p.value} ${p.currency}` : p.value}`

/** Of a failed card's refund, what's still on its way from the Pay Wallet (ADR-0016); 0 once it's all back. */
export const refundLeft = (p: Purchase) => p.status === "failed" && p.refund && !p.refund.paidAt ? p.refund.amount : 0

/** Where a failed card's money is now, in a sentence. */
const refundText = (p: Purchase) => {
  const left = refundLeft(p)
  return left > 0
    ? `${usd(debit(p) - left)} is back in your balance; the last ${usd(left)} is on its way.`
    : "The full amount is back in your balance."
}

/** Where a page of the Activity was last seen, for the Wallet or Purchases. Purchases starts from the Wallet's. */
export const seenFor = (page: ActivityPage, part: SeenPart) =>
  part === "purchases" ? page.purchasesSeenAt ?? page.seenAt : page.seenAt

/**
 * What changed after `seenAt`, a line each, newest first: only what happened without the customer, never what they
 * did themselves. The Wallet's is money that came in (a deposit, cashback); Purchases' a card that couldn't be
 * delivered, and where its money is. Nothing before they've first seen their Activity.
 */
export const news = (
  items: ReadonlyArray<Activity>,
  seenAt: string | undefined,
  part: SeenPart
): Array<{ key: string; text: string }> => {
  if (!seenAt) return []
  const after = (t: string | undefined) => t !== undefined && Date.parse(t) > Date.parse(seenAt)
  return items.flatMap((a) => {
    if (a.kind === "withdrawal") return []
    if (a.kind === "deposit") {
      return part === "wallet" && after(a.at) ? [{ key: a.id, text: `${usd(a.amount)} arrived in your balance.` }] : []
    }
    const p = a.purchase
    if (a.kind === "cashback") {
      return part === "wallet" && after(a.at)
        ? [{ key: `cashback ${p.id}`, text: `${usd(p.draw?.cashback ?? 0)} cashback from your ${cardName(p)}'s Draw.` }]
        : []
    }
    // A failed card's refund paid later moves it on too, so this says where its money is now.
    if (part !== "purchases" || p.status !== "failed" || !after(p.updatedAt)) return []
    return [{ key: `failed ${p.id}`, text: `Your ${cardName(p)} couldn't be delivered. ${refundText(p)}` }]
  })
}

export type Change =
  | { readonly kind: "delivered"; readonly purchase: Purchase }
  | { readonly kind: "failed"; readonly purchase: Purchase; readonly text: string }
  | { readonly kind: "cashback"; readonly purchase: Purchase; readonly amount: number }

/**
 * What happened between two reads of the Activity's first page, for a toast each: a card that arrived or couldn't be
 * delivered, and cashback. Only what was seen to change: a card first read already delivered was watched being bought.
 */
export const changes = (before: ReadonlyArray<Activity>, after: ReadonlyArray<Activity>): Array<Change> => {
  const key = (a: Activity) => `${a.kind}:${"purchase" in a ? a.purchase.id : a.id}`
  const was = new Map(before.map((a) => [key(a), a]))
  return after.flatMap((a): Array<Change> => {
    const old = was.get(key(a))
    if (a.kind === "cashback") {
      return old ? [] : [{ kind: "cashback", purchase: a.purchase, amount: a.purchase.draw?.cashback ?? 0 }]
    }
    if (a.kind !== "card" || old?.kind !== "card" || old.purchase.status === a.purchase.status) return []
    const p = a.purchase
    if (p.status === "delivered") return [{ kind: "delivered", purchase: p }]
    if (p.status === "failed") return [{ kind: "failed", purchase: p, text: refundText(p) }]
    return []
  })
}

/** "Today", "Yesterday", "28 Nov", or "28 Nov 2025" from another year: the Activity's day headings. */
export const dayLabel = (iso: string, now = new Date()) => {
  const d = new Date(iso)
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const ago = Math.round((day(now) - day(d)) / 86_400_000)
  if (ago === 0) return "Today"
  if (ago === 1) return "Yesterday"
  return d.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    ...(d.getFullYear() === now.getFullYear() ? {} : { year: "numeric" })
  })
}
