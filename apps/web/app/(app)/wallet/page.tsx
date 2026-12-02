"use client"

import { BitrefillAccount, BitrefillLimits, CheckoutEmailForm } from "@/components/checkout-email"
import { AddFundsSheet, DepositPanel, WithdrawSheet } from "@/components/funds"
import { HelpLink } from "@/components/help-link"
import { ActivityList, AwayBanner } from "@/components/activity"
import { InTransit } from "@/components/in-transit"
import { DailyReset } from "@/components/local-time"
import { ModePicker } from "@/components/mode-picker"
import { Money } from "@/components/money"
import { SignInCard } from "@/components/sign-in-card"
import { TelegramLink } from "@/components/telegram-link"
import { Toggle } from "@/components/admin/shared"
import { Button } from "@/components/ui/button"
import { useWalletActions } from "@/lib/actions"
import { dollars, toMicro, typedAmount, usd } from "@/lib/format"
import { modeName, sameMode } from "@/lib/modes"
import { pendingMode, setPendingMode } from "@/lib/onboarding"
import { dataOf, useCheckoutEmail, useDepositAddress } from "@/lib/queries"
import { useSession } from "@/lib/session"
import { DEFAULT_LIMITS, type Mode, NO_LIMIT, noLimit } from "@luckout/api"
import { Plus } from "lucide-react"
import { useEffect, useReducer, useState } from "react"
import { toast } from "sonner"

export default function WalletPage() {
  const { accountId, account, ready, token } = useSession()
  const checkout = dataOf(useCheckoutEmail(token))
  const actions = useWalletActions()
  const approved = dataOf(useDepositAddress(token))?.approved
  const [adding, setAdding] = useState(false)
  const [addTab, setAddTab] = useState<"solana" | "chain">("solana")
  const add = (tab: "solana" | "chain") => (setAddTab(tab), setAdding(true))
  const [withdrawing, setWithdrawing] = useState(false)
  const [saving, setSaving] = useState<Mode>()
  // The pre-deposit pick lives in localStorage, which doesn't re-render: nudge it.
  const [, rerender] = useReducer((n: number) => n + 1, 0)

  if (ready && !accountId) {
    return (
      <div className="flex flex-col gap-8">
        <h1 className="font-display text-5xl leading-[0.95] font-extrabold tracking-[-0.03em] sm:text-[64px]">Wallet</h1>
        <SignInCard title="Sign in to see your balance" />
      </div>
    )
  }

  const balance = Number(account?.balance ?? 0)
  const running = account ? Number(account.cashback_received) - Number(account.premiums_paid) : 0
  const today = account && account.day === Math.floor(Date.now() / 86_400_000) ? Number(account.spent_today) : 0
  const daily = account?.daily_limit ?? String(DEFAULT_LIMITS.daily)
  // Still loading: no figure and no mode is shown as theirs until the program has answered.
  const loading = account === undefined
  const chosen = loading ? undefined : account?.default_mode ?? (accountId ? pendingMode(accountId) : undefined) ?? "normal"
  const figure = <span className="inline-block h-10 w-32 animate-pulse rounded-full bg-soft align-middle" />

  const pickMode = async (m: Mode) => {
    if (!accountId || !chosen || sameMode(m, chosen)) return
    // Before the one-time approval there's no account to save it on; the approval opens it on this mode.
    if (!account) {
      setPendingMode(accountId, m)
      rerender()
      toast.success(`${modeName(m)} it is`, { description: "Saved when you set up deposits." })
      return
    }
    setSaving(m)
    await actions.setDefaultMode(m)
    setSaving(undefined)
  }

  return (
    <div className="flex flex-col gap-10">
      <h1 className="font-display text-5xl leading-[0.95] font-extrabold tracking-[-0.03em] sm:text-[64px]">Wallet</h1>

      <section className="grid gap-4 lg:grid-cols-[1.4fr_1fr_1fr]">
        <div className="relative overflow-hidden rounded-[2.25rem] bg-ink p-8 text-white">
          <div className="blob -top-24 -right-16 size-72 bg-lilac opacity-50" aria-hidden="true" />
          <div className="blob -bottom-32 left-24 size-64 bg-gold opacity-35" aria-hidden="true" />
          <div className="relative flex h-full flex-col">
            <p className="text-white/70">Balance in Luckout</p>
            <p className="font-display mt-1 text-6xl leading-none font-extrabold tracking-[-0.03em] sm:text-7xl">
              {account === undefined ? <span className="skeleton inline-block h-14 w-48 rounded-full opacity-30" /> : <Money micro={balance} down />}
            </p>
            <div className="mt-8 flex flex-wrap gap-2">
              <Button variant="gold" onClick={() => add("solana")}><Plus />Add funds</Button>
              <Button variant="light" disabled={!balance} onClick={() => setWithdrawing(true)}>Withdraw</Button>
            </div>
          </div>
        </div>

        <div className={`flex flex-col rounded-[2.25rem] p-7 ${running > 0 ? "bg-gold-soft text-gold-ink" : "card"}`}>
          <p className={running > 0 ? "opacity-80" : "text-ink-soft"}>Running total</p>
          <p className="font-display mt-1 text-5xl font-extrabold tracking-[-0.03em]">
            {loading ? figure : <>{running >= 0 ? "+" : "−"}<Money micro={Math.abs(running)} /></>}
          </p>
          <p className={`mt-auto pt-6 text-sm ${running > 0 ? "opacity-80" : "text-muted"}`}>Cashback minus lucky extras</p>
        </div>

        <div className="card flex flex-col p-7">
          <p className="text-ink-soft">Spent today</p>
          <p className="font-display mt-1 text-5xl font-extrabold tracking-[-0.03em]">{loading ? figure : <Money micro={today} />}</p>
          <div className="mt-auto pt-6">
            <div className="h-2 overflow-hidden rounded-full bg-soft">
              <div className="h-full rounded-full bg-ink transition-[width] duration-500" style={{ width: `${Math.min(100, (today / Number(daily)) * 100)}%` }} />
            </div>
            <p className="mt-2 text-sm text-muted">{noLimit(daily) ? "No daily limit" : <>of {usd(daily)} · resets <DailyReset /></>}</p>
          </div>
        </div>
      </section>

      <AwayBanner />
      <InTransit />
      <ActivityList />

      <section id="deposit" className="flex scroll-mt-28 flex-col gap-4">
        <div>
          <h2 className="font-display text-3xl font-extrabold">{approved === false && !account ? "Set up deposits" : "Deposit Address"}</h2>
          <p className="mt-1 max-w-[60ch] text-ink-soft">Your own Solana address. Send from any exchange or wallet.</p>
        </div>
        <div className="card p-6"><DepositPanel /></div>
        {approved && (
          <Button variant="light" className="self-start" onClick={() => add("chain")}>Top up from another chain</Button>
        )}
      </section>

      <section className="flex flex-col gap-4">
        <div>
          <h2 className="font-display text-3xl font-extrabold">Default mode</h2>
          <p className="mt-1 max-w-[60ch] text-ink-soft"><HelpLink href="/docs/modes">Compare modes</HelpLink></p>
        </div>
        <ModePicker value={saving ?? chosen} onChange={pickMode} saving={saving} savedDefault={account?.default_mode} label="Default mode" />
      </section>

      {account && <Limits per={account.per_purchase_limit} daily={daily} />}

      {checkout?.needed && (
        <section className="flex flex-col gap-4">
          <div>
            <h2 className="font-display text-3xl font-extrabold">Email for your cards</h2>
            {!checkout.email && <p className="mt-1 max-w-[60ch] text-ink-soft">Bitrefill needs one before your first card.</p>}
          </div>
          <div className="card p-6">
            <CheckoutEmailForm titled onSaved={() => toast.success("Email saved")} />
          </div>
          {checkout.bitrefill === undefined && <BitrefillLimits />}
        </section>
      )}

      {checkout?.bitrefill !== undefined && (
        <section className="flex flex-col gap-4">
          <h2 className="font-display text-3xl font-extrabold">Bitrefill account</h2>
          <p className="max-w-[60ch] text-ink-soft">Our card supplier, not affiliated with Luckout.</p>
          <BitrefillLimits />
          <BitrefillAccount />
        </section>
      )}

      <section className="flex flex-col gap-4">
        <h2 className="font-display text-3xl font-extrabold">Telegram</h2>
        <TelegramLink />
      </section>

      <AddFundsSheet open={adding} onOpenChange={setAdding} tab={addTab} />
      <WithdrawSheet open={withdrawing} onOpenChange={setWithdrawing} />
    </div>
  )
}

/** Micro-USDC strings from the program; "No limit" is u64::MAX, which no JS number holds exactly. */
function Limits({ per, daily }: { per: string; daily: string }) {
  const actions = useWalletActions()
  const [a, setA] = useState("")
  const [b, setB] = useState("")
  const [offA, setOffA] = useState(false)
  const [offB, setOffB] = useState(false)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    setOffA(noLimit(per))
    setOffB(noLimit(daily))
    setA(noLimit(per) ? "" : dollars(Number(per)))
    setB(noLimit(daily) ? "" : dollars(Number(daily)))
  }, [per, daily])
  /** What a field would save: NO_LIMIT, micro-USDC, or undefined if it isn't an amount. */
  const next = (off: boolean, v: string) => (off ? NO_LIMIT : toMicro(v) >= 0 ? String(toMicro(v)) : undefined)
  const nextPer = next(offA, a)
  const nextDaily = next(offB, b)
  const same = (n: string | undefined, now: string) => (noLimit(now) ? n === NO_LIMIT : n === now)
  const changed = !same(nextPer, per) || !same(nextDaily, daily)

  return (
    <section id="limits" className="flex scroll-mt-28 flex-col gap-4">
      <div>
        <h2 className="font-display text-3xl font-extrabold">Spending limits</h2>
        <p className="mt-1 max-w-[60ch] text-ink-soft">
          Enforced on Solana, even for Telegram. <HelpLink href="/docs/limits#your-spending-limits">How limits work</HelpLink>
        </p>
      </div>
      <div className="card flex flex-col gap-5 p-6">
        <div className="flex flex-col gap-5 sm:flex-row sm:items-end">
          {[
            { id: "limit-per", label: "Per purchase", value: a, set: setA, off: offA, setOff: setOffA },
            { id: "limit-day", label: "Per day", value: b, set: setB, off: offB, setOff: setOffB }
          ].map((f) => (
            <div key={f.id} className="flex flex-1 flex-col gap-2">
              <div className="flex items-center justify-between gap-3">
                <label htmlFor={f.id} className="font-semibold">{f.label}</label>
                <span className="flex items-center gap-2 text-sm text-ink-soft">
                  No limit
                  <Toggle on={f.off} onChange={f.setOff} label={`No ${f.label.toLowerCase()} limit`} />
                </span>
              </div>
              <span className="relative">
                {!f.off && <span className="pointer-events-none absolute top-1/2 left-4 -translate-y-1/2 font-semibold text-muted">$</span>}
                <input
                  id={f.id}
                  className="field !pl-8 disabled:opacity-60"
                  inputMode="decimal"
                  disabled={f.off}
                  placeholder={f.off ? "No limit" : undefined}
                  value={f.off ? "" : f.value}
                  onChange={(e) => f.set(typedAmount(e.target.value))}
                  aria-invalid={!f.off && !(toMicro(f.value) >= 0)}
                />
              </span>
            </div>
          ))}
          <Button
            size="md"
            className="sm:mb-0.5"
            loading={busy}
            disabled={!changed || !nextPer || !nextDaily}
            onClick={async () => {
              if (!nextPer || !nextDaily) return
              setBusy(true)
              await actions.setLimits(nextPer, nextDaily)
              setBusy(false)
            }}
          >
            Save limits
          </Button>
        </div>
        {(offA || offB) && (
          <p role="note" className="rounded-2xl bg-warn-soft p-4 text-[15px] text-warn">
            {offA && offB
              ? "With no limits, any purchase (yours, the bot's or our server's) can spend your whole balance."
              : offA
              ? "With no per-purchase limit, one purchase can spend your whole daily limit."
              : "With no daily limit, purchases can spend your whole balance in a day."}
          </p>
        )}
      </div>
    </section>
  )
}
