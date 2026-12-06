// What the admin's Purchases and Users pages work out from what they loaded. No imports, so `node --test` can load it.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/**
 * The purchase id typed or pasted into the Purchases filter, if that is what it is: the page then asks the server
 * for that one purchase, which may be older than the latest 300 the list holds (an id from an alert often is).
 */
export const purchaseIdIn = (filter: string) => {
  const t = filter.trim().toLowerCase()
  return UUID.test(t) ? t : undefined
}

/**
 * What the listed customers hold in all. A balance Solana didn't answer for is missing, so the sum is then only
 * a floor: `partial` says so.
 */
export const heldByAll = (users: ReadonlyArray<{ readonly balance?: number | undefined }>) => ({
  micro: users.reduce((sum, u) => sum + (u.balance ?? 0), 0),
  partial: users.some((u) => u.balance === undefined)
})

/**
 * A purchase's times, ours and Bitrefill's, in seconds after it was created, so the admin sees whose time a slow card
 * spent: "Bitrefill invoice 0.8 s · we paid 4.2 s · Bitrefill saw it 6.0 s · confirmed 6.1 s · delivered 6.2 s".
 */
export const timeline = (p: {
  readonly createdAt: string
  readonly paidAt?: string | undefined
  readonly bitrefillTimes?: {
    readonly created?: string | undefined
    readonly detected?: string | undefined
    readonly confirmed?: string | undefined
    readonly delivered?: string | undefined
  } | undefined
}) => {
  const t = p.bitrefillTimes ?? {}
  const from = Date.parse(p.createdAt)
  const steps: Array<[string, string | undefined]> = [
    ["Bitrefill invoice", t.created],
    ["we paid", p.paidAt],
    ["Bitrefill saw it", t.detected],
    ["confirmed", t.confirmed],
    ["delivered", t.delivered]
  ]
  return steps.flatMap(([label, at]) => at ? [`${label} ${((Date.parse(at) - from) / 1000).toFixed(1)} s`] : []).join(
    " · "
  )
}

/** The Purchases page's status chips: each step in one group. Everything not yet settled, failed or stuck is open. */
export type StepGroup = "open" | "stuck" | "settled" | "failed"
export const STEP_GROUPS: ReadonlyArray<{ readonly id: StepGroup; readonly label: string }> = [
  { id: "open", label: "In progress" },
  { id: "stuck", label: "Stuck" },
  { id: "settled", label: "Settled" },
  { id: "failed", label: "Failed" }
]
export const stepGroup = (step: string): StepGroup =>
  step === "settled"
    ? "settled"
    : step === "stuck"
    ? "stuck"
    : step === "failed" || step === "rejected"
    ? "failed"
    : "open"
