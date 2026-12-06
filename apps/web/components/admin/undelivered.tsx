"use client"

import { shortAccount } from "@/components/avatar"
import { ValueSheet } from "@/components/admin/controls"
import { ago } from "@/components/admin/shared"
import { Button } from "@/components/ui/button"
import { errorMessage, mutate } from "@/lib/api"
import { explorer } from "@/lib/chain"
import { usd } from "@/lib/format"
import { useSession } from "@/lib/session"
import { REFUND_DUE_DAYS, type UndeliveredCard } from "@luckout/api"
import { Check, ExternalLink } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"

const RUNBOOK = "https://github.com/hrsh22/luckout/blob/main/deploy/RUNBOOK.md#a-card-bitrefill-didnt-deliver"

const Tx = ({ sig, children }: { sig: string; children: string }) => (
  <a
    href={explorer(sig)}
    target="_blank"
    rel="noreferrer"
    className="inline-flex items-center gap-1 underline underline-offset-2"
  >
    {children}
    <ExternalLink size={12} aria-hidden="true" />
  </a>
)

const customerRefund = (c: UndeliveredCard) =>
  c.refund === "paid"
    ? "refunded at once"
    : c.refund === "pending"
    ? `${usd(c.refundPending ?? 0)} still owed from the Pay Wallet`
    : `${usd(c.refundPending ?? 0)} paid later from the Pay Wallet`

/** The invoice's state, as its pill says it. */
const pill = (c: UndeliveredCard, owed: number) =>
  c.claimed?.unsure
    ? { text: "Refund found, check it", tone: "bg-warn-soft! text-warn" }
    : c.claimed
    ? { text: "Refund received", tone: "bg-good-soft! text-good" }
    : c.overdue
    ? { text: "Refund overdue", tone: "bg-bad-soft! text-bad" }
    : { text: `Bitrefill owes ${usd(owed)}`, tone: "bg-warn-soft! text-warn" }

/**
 * Cards we paid Bitrefill for that it didn't deliver (ADR-0016), one invoice each: the server's watch for Bitrefill's
 * refund to the Pay Wallet, what asking Bitrefill support for a late one needs (deploy/RUNBOOK.md), where each customer's
 * refund is, and an admin's own mark, or clearing a wrong one.
 */
export function UndeliveredList({ cards }: { cards: ReadonlyArray<UndeliveredCard> }) {
  const { token } = useSession()
  const [marking, setMarking] = useState<UndeliveredCard>()
  const [clearing, setClearing] = useState<string>()
  const invoices = [...Map.groupBy(cards, (c) => c.checkoutId).values()]
  const clear = async (c: UndeliveredCard) => {
    setClearing(c.checkoutId)
    try {
      await mutate({ admin: [] }, (client) => client.admin.unclaimed({ params: { id: c.checkoutId } }), token)
      toast.success(`Invoice ${c.invoiceId}: refund mark cleared`)
    } catch (e) {
      toast.error(errorMessage(e))
    } finally {
      setClearing(undefined)
    }
  }
  return (
    <div className="card flex flex-col gap-5 p-7">
      <div>
        <p className="font-semibold">Paid, not delivered</p>
        <p className="mt-1 text-sm text-muted">
          Refunds are marked when they reach the Pay Wallet. None after {REFUND_DUE_DAYS} days? Ask Bitrefill (<a
            href={RUNBOOK}
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-2"
          >
            how
          </a>).
        </p>
      </div>
      {invoices.length === 0
        ? (
          <p className="flex items-center gap-3 rounded-[1.5rem] bg-good-soft p-5 font-medium text-good">
            <Check size={20} aria-hidden="true" />Every paid card was delivered.
          </p>
        )
        : (
          <ul className="flex flex-col gap-3">
            {invoices.map((group) => {
              const c = group[0]!
              const state = pill(c, group.reduce((s, x) => s + x.amount, 0))
              return (
                <li key={c.checkoutId} className="flex flex-col gap-3 rounded-[1.5rem] bg-soft p-5">
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
                    <div className="min-w-0 flex-1">
                      <p className="flex flex-wrap items-center gap-2 font-semibold">
                        Invoice {c.invoiceId}
                        <span className={`pill ${state.tone}`}>{state.text}</span>
                      </p>
                      <p className="mt-1 text-sm text-muted">
                        {shortAccount(c.accountId)} · paid {c.paidAt ? ago(c.paidAt) : ""} ·{" "}
                        <Tx sig={c.payTx}>payment</Tx> · {c.advance > 0 ? `${usd(c.advance)} advanced` : "no advance"}
                      </p>
                      <p className="mt-1 text-sm text-muted">
                        Bitrefill says refunded: {c.bitrefillRefunded}
                        {c.paymentSeen !== undefined && <> · saw our payment: {c.paymentSeen ? "yes" : "no"}</>}
                      </p>
                    </div>
                    {c.claimed
                      ? (
                        <div className="flex flex-col items-start gap-2 sm:items-end">
                          <p className="text-sm text-muted">
                            {c.claimed.by === "server"
                              ? "Found by the server"
                              : `Marked by ${shortAccount(c.claimed.by)}`} {ago(c.claimed.at)} ·{" "}
                            <Tx sig={c.claimed.tx}>refund</Tx>
                            {c.claimed.short ? ` · ${usd(c.claimed.short)} short` : ""}
                          </p>
                          {c.claimed.unsure && (
                            <p className="text-sm text-warn">Right amount, but not from the address we paid.</p>
                          )}
                          <Button
                            size="sm"
                            variant="light"
                            disabled={clearing === c.checkoutId}
                            onClick={() => clear(c)}
                          >
                            Not the refund? Clear it
                          </Button>
                        </div>
                      )
                      : (
                        <Button size="sm" variant="light" onClick={() => setMarking(c)}>
                          Mark Bitrefill's refund received
                        </Button>
                      )}
                  </div>
                  <ul className="flex flex-col gap-1 text-sm text-ink-soft">
                    {group.map((x) => (
                      <li key={x.purchaseId}>
                        {x.voucherName} {x.value}, {usd(x.amount)}: customer {customerRefund(x)}
                        {x.refundTx && (
                          <>
                            {" "}
                            · <Tx sig={x.refundTx}>transaction</Tx>
                          </>
                        )}
                      </li>
                    ))}
                  </ul>
                </li>
              )
            })}
          </ul>
        )}
      <ValueSheet
        kind="signature"
        open={!!marking}
        onClose={() => setMarking(undefined)}
        title="Bitrefill's refund received"
        description={`The transaction that brought invoice ${
          marking?.invoiceId ?? ""
        }'s refund to the Pay Wallet. Only records it; no money moves.`}
        label="Transaction signature"
        save={() => "Mark it received"}
        onSave={async (tx) => {
          try {
            await mutate(
              { admin: [] },
              (c) => c.admin.claimed({ params: { id: marking!.checkoutId }, payload: { tx } }),
              token
            )
            toast.success(`Invoice ${marking!.invoiceId}: Bitrefill's refund marked received`)
            return true
          } catch (e) {
            toast.error(errorMessage(e))
            return false
          }
        }}
      />
    </div>
  )
}
