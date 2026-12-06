"use client"

import { CashbackCapSheet } from "@/components/admin/cashback-cap"
import { ValueSheet } from "@/components/admin/controls"
import { useOverview } from "@/components/admin/data"
import { KeyTile } from "@/components/admin/keys"
import { Loading } from "@/components/admin/overview"
import { OwnerBanner, useOwner } from "@/components/admin/owner"
import { FundReserveSheet, WithdrawSheet } from "@/components/admin/reserve"
import { AdminPage, Bar, LastFigures, Section } from "@/components/admin/shared"
import { UndeliveredList } from "@/components/admin/undelivered"
import { shortAccount } from "@/components/avatar"
import { Money } from "@/components/money"
import { Button } from "@/components/ui/button"
import { NEAR_LIMIT } from "@/lib/admin-attention"
import { errorMessage } from "@/lib/api"
import { capText, maxCashbackAt } from "@/lib/cashback-cap"
import { dollars, toMicro, usd } from "@/lib/format"
import type { AdminOverview } from "@luckout/api"
import { Plus, Wallet } from "lucide-react"
import { type ReactNode, useState } from "react"

// Money: the program's funds (the Cashback Reserve and Proceeds), our two keys and the daily repay cap, Bitrefill's
// limits, and cards we paid for that weren't delivered. Program moves sign in the owner's wallet (owner.tsx).

type Open = "fund" | "withdraw-reserve" | "withdraw-proceeds" | "cap" | "repay" | "min-lucky"

export function AdminMoney() {
  const { o, error } = useOverview()
  if (!o) {
    return error
      ? (
        <AdminPage title="Money">
          <p role="alert" className="font-medium text-bad">{errorMessage(error)}</p>
        </AdminPage>
      )
      : <Loading />
  }
  return (
    <>
      {!!error && <LastFigures error={error} className="mb-4" />}
      <MoneyPage o={o} />
    </>
  )
}

function MoneyPage({ o }: { o: AdminOverview }) {
  const owner = useOwner(o)
  const [open, setOpen] = useState<Open>()
  const close = () => setOpen(undefined)
  const show = (what: Open) => owner.asOwner(() => setOpen(what))
  const r = o.reserve
  const toOwner = { id: "owner" as const, label: `the owner's USDC account (${shortAccount(o.program.owner)})` }

  return (
    <AdminPage title="Money">
      <OwnerBanner o={o} owner={owner} />

      <Section
        id="program-funds"
        title="The program's funds"
        body="Held in the Vault. Moves sign in the owner's wallet."
      >
        <div className="grid gap-4 lg:grid-cols-3">
          <div className="relative overflow-hidden rounded-[2.25rem] bg-ink p-7 text-white sm:p-8 lg:col-span-2">
            <div className="blob -top-24 -right-16 size-72 bg-lilac opacity-50" aria-hidden="true" />
            <div className="blob -bottom-32 left-24 size-64 bg-gold opacity-30" aria-hidden="true" />
            <div className="relative flex h-full flex-col">
              <p className="text-white/70">Cashback Reserve, free</p>
              <p className="font-display mt-1 text-5xl leading-none font-extrabold tracking-[-0.03em] sm:text-6xl">
                <Money micro={r.free} />
              </p>
              <dl className="mt-5 grid grid-cols-2 gap-x-6 gap-y-3 text-sm sm:grid-cols-3">
                <Fact label="Locked">{usd(r.locked)}</Fact>
                <Fact label="Most back per card">
                  {usd(r.maxCashback)} <span className="text-white/60">({capText(r.cashbackCap)})</span>
                </Fact>
                <Fact label="Smallest Lucky Checkout">{usd(r.minLuckyCheckout)}</Fact>
              </dl>
              <div className="mt-auto flex flex-wrap gap-2 pt-7">
                <Button variant="gold" onClick={show("fund")}>
                  <Plus />Fund
                </Button>
                <Button variant="onColor" className="text-white!" disabled={!r.free} onClick={show("withdraw-reserve")}>
                  Withdraw
                </Button>
                <Button variant="onColor" className="text-white!" onClick={show("cap")}>Cashback cap</Button>
                <Button variant="onColor" className="text-white!" onClick={show("min-lucky")}>
                  Smallest Lucky Checkout
                </Button>
              </div>
            </div>
          </div>

          <div className="card flex flex-col p-7">
            <p className="text-ink-soft">Proceeds</p>
            <p className="font-display mt-1 text-5xl font-extrabold tracking-[-0.03em]">
              <Money micro={r.proceeds} />
            </p>
            <p className="mt-2 text-sm text-muted">Card prices held back by the daily repay cap.</p>
            <p className={`mt-4 text-sm ${r.customers < 0 ? "font-semibold text-bad" : "text-muted"}`}>
              {r.customers < 0
                ? `The Vault holds ${usd(r.held)}, less than reserve + Proceeds. Pause and investigate now.`
                : `Customers hold ${usd(r.customers)}. Vault total ${usd(r.held)}.`}
            </p>
            <div className="mt-auto pt-6">
              <Button variant="soft" disabled={!r.proceeds} onClick={show("withdraw-proceeds")}>Withdraw</Button>
            </div>
          </div>
        </div>
      </Section>

      <Section
        id="keys"
        title="Our keys"
        body="The fee payer pays every fee; the Pay Wallet pays Bitrefill and is repaid from the Vault."
      >
        <div className="grid gap-4 md:grid-cols-3">
          {o.keys.map((k) => (
            <div
              key={k.role}
              id={k.role === "feePayer" ? "fee-payer" : "pay-wallet"}
              className="flex scroll-mt-28 flex-col *:flex-1"
            >
              <KeyTile k={k} owner={owner} ownerAddress={o.program.owner} />
            </div>
          ))}
          <div id="repay" className="flex scroll-mt-28 flex-col *:flex-1">
            <RepayCard r={o.repay} onChange={show("repay")} />
          </div>
        </div>
      </Section>

      <Section id="limits" title="Bitrefill limits">
        <LimitsCard o={o} />
      </Section>

      <Section id="undelivered" title="Paid, not delivered">
        <UndeliveredList cards={o.undelivered} />
      </Section>

      <FundReserveSheet open={open === "fund"} onClose={close} owner={owner} />
      <CashbackCapSheet open={open === "cap"} onClose={close} o={o} owner={owner} />
      <WithdrawSheet
        open={open === "withdraw-reserve"}
        onClose={close}
        title="Withdraw from the reserve"
        available={r.free}
        to={[toOwner]}
        preview={(m) => {
          const after = r.free - m
          return `Free reserve after: ${usd(after)}. Most cashback per card: ${
            usd(maxCashbackAt(r.cashbackCap, after))
          }.`
        }}
        onWithdraw={(m) =>
          owner.sign(
            { _tag: "withdraw_reserve", amount: m },
            `Withdrawing ${usd(m)} from the reserve`,
            `${usd(m)} sent to the owner`
          )}
      />
      <WithdrawSheet
        open={open === "withdraw-proceeds"}
        onClose={close}
        title="Withdraw Proceeds"
        available={r.proceeds}
        to={[toOwner, { id: "payWallet", label: "the Pay Wallet, as float" }]}
        preview={() => "Only Proceeds move; customers' Balances and the reserve stay where they are."}
        onWithdraw={(m, to) =>
          owner.sign(
            { _tag: "withdraw_proceeds", amount: m, to },
            `Withdrawing ${usd(m)} of Proceeds`,
            `${usd(m)} sent to ${to === "owner" ? "the owner" : "the Pay Wallet"}`
          )}
      />
      <ValueSheet
        kind="amount"
        onClose={close}
        open={open === "repay"}
        title="Daily repay cap"
        description="Most that may move from the Vault to the Pay Wallet per UTC day (repays + advances). Keep it about 2× the busiest day."
        label="Repay up to, each day"
        initial={dollars(o.repay.dailyCap)}
        save={(v) => `Set it to ${usd(toMicro(v))} a day`}
        onSave={(v) =>
          owner.sign(
            { _tag: "set_repay_cap", daily: toMicro(v) },
            "Saving the repay cap",
            `Repay cap: ${usd(toMicro(v))} a day`
          )}
      />
      <ValueSheet
        kind="amount"
        onClose={close}
        open={open === "min-lucky"}
        title="Smallest Lucky Checkout"
        description="A Checkout's Lucky Amounts must total at least this. The margin covers the Draw fee from about $0.65."
        label="Lucky Amount per Checkout, at least"
        initial={dollars(r.minLuckyCheckout)}
        save={(v) => `Set it to ${usd(toMicro(v))}`}
        onSave={(v) =>
          owner.sign(
            { _tag: "set_min_lucky_checkout", amount: toMicro(v) },
            "Saving the smallest Lucky Checkout",
            `Smallest Lucky Checkout: ${usd(toMicro(v))}`
          )}
      />
    </AdminPage>
  )
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-white/60">{label}</dt>
      <dd className="font-semibold">{children}</dd>
    </div>
  )
}

/** The monitor warns at 80% of the cap (ADR-0015). */
function RepayCard({ r, onChange }: { r: AdminOverview["repay"]; onChange: () => void }) {
  const used = r.dailyCap > 0 ? r.repaidToday / r.dailyCap : 1
  const near = used >= NEAR_LIMIT
  return (
    <div className="card flex flex-col p-6">
      <p className="flex items-center gap-2 font-semibold">
        <Wallet size={18} className="text-muted" aria-hidden="true" />Daily repay
      </p>
      <p className="mt-1 text-sm text-muted">Vault to Pay Wallet today (UTC): repays and advances.</p>
      <p className="font-display mt-5 text-4xl font-extrabold tracking-[-0.02em]">
        {usd(r.repaidToday)} <span className="text-lg font-bold text-muted">of {usd(r.dailyCap)}</span>
      </p>
      <div className="mt-3">
        <Bar value={used} tone={near ? "warn" : "good"} />
      </div>
      <dl className="mt-4 grid grid-cols-2 gap-3 text-sm">
        <div>
          <dt className="text-muted">Advanced, undelivered</dt>
          <dd className="font-semibold">{usd(r.advanced)}</dd>
        </div>
        <div>
          <dt className="text-muted">Refunds owed</dt>
          <dd className={`font-semibold ${r.refundsPending > 0 ? "text-warn" : ""}`}>{usd(r.refundsPending)}</dd>
        </div>
      </dl>
      <div className="mt-auto pt-5">
        <Button size="sm" variant={near ? "primary" : "soft"} onClick={onChange}>
          Change the cap
        </Button>
      </div>
    </div>
  )
}

/** Bitrefill's limits: our paying address's own (ADR-0015), and each Checkout Email's, shown by the busiest one. */
function LimitsCard({ o }: { o: AdminOverview }) {
  const c = o.checkout
  const groups: ReadonlyArray<
    [string, ReactNode, ReadonlyArray<{ label: string; used: number; cap: number; show: (n: number) => string }>]
  > = [
    ["Our paying address", "Bitrefill's limit on the address that pays every invoice.", [
      { label: "Last 24 hours", used: o.paying.daily, cap: o.paying.limits.daily, show: usd },
      { label: "Last 30 days", used: o.paying.monthly, cap: o.paying.limits.monthly, show: usd }
    ]],
    [
      "The busiest Checkout Email",
      (
        <>
          Per email: {c.limits.orders} cards and {usd(c.limits.daily)} a day, {usd(c.limits.monthly)} a month.{" "}
          {c.emails} emails given, {c.connected} on their own Bitrefill.
        </>
      ),
      [
        { label: "Cards today", used: c.busiest.orders, cap: c.limits.orders, show: String },
        { label: "Spent today", used: c.busiest.daily, cap: c.limits.daily, show: usd },
        { label: "Spent in 30 days", used: c.busiest.monthly, cap: c.limits.monthly, show: usd }
      ]
    ]
  ]
  return (
    <div className="card grid gap-8 p-7 lg:grid-cols-2">
      {groups.map(([title, body, rows]) => (
        <div key={title} className="flex flex-col gap-4">
          <div>
            <p className="font-semibold">{title}</p>
            <p className="mt-1 text-sm text-muted">{body}</p>
          </div>
          {rows.map((r) => (
            <div key={r.label} className="flex flex-col gap-1.5">
              <p className="flex justify-between gap-2 text-sm">
                <span className="text-muted">{r.label}</span>
                <span className="font-semibold">
                  {r.show(r.used)} <span className="font-normal text-muted">of {r.show(r.cap)}</span>
                </span>
              </p>
              <Bar value={r.cap > 0 ? r.used / r.cap : 0} tone={r.used >= r.cap * NEAR_LIMIT ? "warn" : "good"} />
            </div>
          ))}
        </div>
      ))}
    </div>
  )
}
