import type { Activity, Purchase } from "@luckout/api"
import { usd } from "./format.ts"

/** What a card took from the Balance: the price it was admitted at. */
export const debit = (p: Purchase) => p.maxPrice ?? p.referencePrice

/** "Swiggy 500 INR" */
export const cardName = (p: Purchase) => `${p.voucherName} ${p.currency ? `${p.value} ${p.currency}` : p.value}`

/** Of a failed card's refund, what's still on its way from the Pay Wallet (ADR-0016); 0 once it's all back. */
export const refundLeft = (p: Purchase) => (p.status === "failed" && p.refund && !p.refund.paidAt ? p.refund.amount : 0)

/**
 * What changed after `seenAt`, a line each, newest first: only what happened without the customer (a card that
 * couldn't be delivered and its refund, cashback, a deposit), never what they did themselves. Nothing before they've
 * first seen their Activity.
 */
export const news = (items: ReadonlyArray<Activity>, seenAt: string | undefined): Array<{ key: string; text: string }> => {
  if (!seenAt) return []
  const after = (t: string | undefined) => t !== undefined && Date.parse(t) > Date.parse(seenAt)
  return items.flatMap((a) => {
    if (a.kind === "deposit") return after(a.at) ? [{ key: a.id, text: `${usd(a.amount)} arrived in your balance.` }] : []
    if (a.kind === "withdrawal") return []
    const p = a.purchase
    if (a.kind === "cashback") return after(a.at) ? [{ key: `cashback ${p.id}`, text: `${usd(p.draw?.cashback ?? 0)} cashback from your ${cardName(p)}'s Draw.` }] : []
    // A failed card's refund paid later moves it on too, so this says where its money is now.
    if (p.status !== "failed" || !after(p.updatedAt)) return []
    const left = refundLeft(p)
    return [{
      key: `failed ${p.id}`,
      text: `Your ${cardName(p)} couldn't be delivered. ${
        left > 0 ? `${usd(debit(p) - left)} is back in your balance; the last ${usd(left)} is on its way.` : "The full amount is back in your balance."
      }`
    }]
  })
}

/** "Today", "Yesterday", "28 Nov", or "28 Nov 2025" from another year: the Activity's day headings. */
export const dayLabel = (iso: string, now = new Date()) => {
  const d = new Date(iso)
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const ago = Math.round((day(now) - day(d)) / 86_400_000)
  if (ago === 0) return "Today"
  if (ago === 1) return "Yesterday"
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", ...(d.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) })
}
