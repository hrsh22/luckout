"use client"

import { ActivityList, AwayBanner } from "@/components/activity"
import { AddFundsSheet, DepositPanel, WithdrawSheet } from "@/components/funds"
import { InTransit } from "@/components/in-transit"
import { DailyReset } from "@/components/local-time"
import { Money } from "@/components/money"
import { SignInCard } from "@/components/sign-in-card"
import { Button } from "@/components/ui/button"
import { usd } from "@/lib/format"
import { dataOf, useActivity, useDepositAddress } from "@/lib/queries"
import { useSession } from "@/lib/session"
import { DEFAULT_LIMITS, noLimit } from "@luckout/api"
import { Plus } from "lucide-react"
import { useState } from "react"

/** The money: balance, what's moving, every change to it, and the Deposit Address. Settings has the rest. */
export default function WalletPage() {
  const { accountId, account, ready, token } = useSession()
  const approved = dataOf(useDepositAddress(token))?.approved
  const hasActivity = !!useActivity(token).items?.length
  const [adding, setAdding] = useState(false)
  const [addTab, setAddTab] = useState<"solana" | "chain">("solana")
  const add = (tab: "solana" | "chain") => (setAddTab(tab), setAdding(true))
  const [withdrawing, setWithdrawing] = useState(false)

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
  // Still loading: no figure is shown until the program has answered.
  const loading = account === undefined
  const figure = <span className="inline-block h-8 w-24 animate-pulse rounded-full bg-soft align-middle sm:h-10 sm:w-32" />
  const stat = "font-display mt-1 text-3xl font-extrabold tracking-[-0.03em] sm:text-5xl"

  return (
    <div className="flex flex-col gap-10">
      <h1 className="font-display text-5xl leading-[0.95] font-extrabold tracking-[-0.03em] sm:text-[64px]">Wallet</h1>

      <section className="grid gap-3 sm:gap-4 lg:grid-cols-[1.4fr_2fr]">
        <div className="relative overflow-hidden rounded-[2.25rem] bg-ink p-8 text-white">
          <div className="blob -top-24 -right-16 size-72 bg-lilac opacity-50" aria-hidden="true" />
          <div className="blob -bottom-32 left-24 size-64 bg-gold opacity-35" aria-hidden="true" />
          <div className="relative flex h-full flex-col">
            <p className="text-white/70">Balance in Luckout</p>
            <p className="font-display mt-1 text-6xl leading-none font-extrabold tracking-[-0.03em] sm:text-7xl">
              {loading ? <span className="skeleton inline-block h-14 w-48 rounded-full opacity-30" /> : <Money micro={balance} down />}
            </p>
            <div className="mt-8 flex flex-wrap gap-2">
              <Button variant="gold" onClick={() => add("solana")}><Plus />Add funds</Button>
              <Button variant="light" disabled={!balance} onClick={() => setWithdrawing(true)}>Withdraw</Button>
            </div>
          </div>
        </div>

        {/* Side by side even on a phone, so Activity starts higher. */}
        <div className="grid grid-cols-2 gap-3 sm:gap-4">
          <div className={`flex flex-col rounded-[1.75rem] p-5 sm:rounded-[2.25rem] sm:p-7 ${running > 0 ? "bg-gold-soft text-gold-ink" : "card"}`}>
            <p className={`text-sm sm:text-base ${running > 0 ? "opacity-80" : "text-ink-soft"}`}>Running total</p>
            <p className={stat}>{loading ? figure : <>{running >= 0 ? "+" : "−"}<Money micro={Math.abs(running)} /></>}</p>
            <p className={`mt-auto pt-4 text-xs sm:pt-6 sm:text-sm ${running > 0 ? "opacity-80" : "text-muted"}`}>Cashback minus lucky extras</p>
          </div>

          <div className="card flex flex-col rounded-[1.75rem] p-5 sm:rounded-[2.25rem] sm:p-7">
            <p className="text-sm text-ink-soft sm:text-base">Spent today</p>
            <p className={stat}>{loading ? figure : <Money micro={today} />}</p>
            <div className="mt-auto pt-4 sm:pt-6">
              <div className="h-2 overflow-hidden rounded-full bg-soft">
                <div className="h-full rounded-full bg-ink transition-[width] duration-500" style={{ width: `${Math.min(100, (today / Number(daily)) * 100)}%` }} />
              </div>
              <p className="mt-2 text-xs text-muted sm:text-sm">{noLimit(daily) ? "No daily limit" : <>of {usd(daily)} · resets <DailyReset /></>}</p>
            </div>
          </div>
        </div>
      </section>

      <AwayBanner />
      <InTransit />

      {/* Wide screens: Activity beside the Deposit Address, rather than rows a whole screen wide. */}
      <div className={`grid gap-10 lg:items-start ${hasActivity ? "lg:grid-cols-[minmax(0,1fr)_420px]" : ""}`}>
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
      </div>

      <AddFundsSheet open={adding} onOpenChange={setAdding} tab={addTab} />
      <WithdrawSheet open={withdrawing} onOpenChange={setWithdrawing} />
    </div>
  )
}
