"use client"

import { shortAccount } from "@/components/avatar"
import { ago, stepLabel } from "@/components/admin/shared"
import { Button, buttonVariants } from "@/components/ui/button"
import { errorMessage, mutate } from "@/lib/api"
import { useSession } from "@/lib/session"
import type { AttentionPurchase } from "@luckout/api"
import { ArrowUpRight, RotateCw } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"

const RUNBOOK = "https://github.com/hrsh22/luckout/blob/main/deploy/RUNBOOK.md#a-purchase-is-stuck"

/** A purchase that needs a look, with Retry now when that is safe, else the runbook. */
export function AttentionRow({ a }: { a: AttentionPurchase }) {
  const { token } = useSession()
  const [busy, setBusy] = useState(false)
  const retry = async () => {
    setBusy(true)
    try {
      await mutate({ admin: [] }, (c) => c.admin.retry({ params: { id: a.id } }), token)
      toast.success("Queued, retrying within a minute")
    } catch (e) {
      toast.error(errorMessage(e))
    }
    setBusy(false)
  }
  return (
    <li className="flex flex-col gap-3 rounded-[1.5rem] bg-soft p-5 sm:flex-row sm:items-start">
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-2 font-semibold">
          {a.voucherName} {a.value}
          <span className={`pill ${a.step === "stuck" ? "bg-bad-soft! text-bad" : "bg-warn-soft! text-warn"}`}>
            {stepLabel(a.step)}
          </span>
        </p>
        <p className="mt-1 text-sm text-muted">
          {shortAccount(a.accountId)} · {ago(a.createdAt)} · {a.attempts} attempts
        </p>
        {a.error && <p className="mt-2 line-clamp-3 text-sm text-ink-soft">{a.error}</p>}
      </div>
      {a.retryable
        ? (
          <Button size="sm" variant="light" loading={busy} onClick={retry}>
            <RotateCw />Retry now
          </Button>
        )
        : (
          <a
            href={RUNBOOK}
            target="_blank"
            rel="noreferrer"
            className={buttonVariants({ size: "sm", variant: "light" })}
          >
            Manual check<ArrowUpRight />
          </a>
        )}
    </li>
  )
}
