"use client"

import { ShopControls, ShopSwitch, useSetSales } from "@/components/admin/controls"
import { useOverview } from "@/components/admin/data"
import { amountText, keyFill, KeySheet } from "@/components/admin/keys"
import { OwnerBanner, useOwner } from "@/components/admin/owner"
import { AttentionRow } from "@/components/admin/purchases"
import { AdminPage, Bar, LastFigures, Section } from "@/components/admin/shared"
import { Money } from "@/components/money"
import { Button, buttonVariants } from "@/components/ui/button"
import { type AttentionItem, attention, type KeyRole, NEAR_LIMIT } from "@/lib/admin-attention"
import { errorMessage } from "@/lib/api"
import { liveAverage } from "@/lib/chain"
import { usd } from "@/lib/format"
import { dataOf, useShopStatus } from "@/lib/queries"
import type { AdminOverview } from "@luckout/api"
import { ArrowUpRight, CircleAlert, CircleCheck, TriangleAlert } from "lucide-react"
import Link from "next/link"
import { type ReactNode, useState } from "react"

// The admin's first page: is anything wrong, and what to tap. Everything here is a summary; the full cards and their
// sheets live on Money and Settings.

/** Purchases that need a look, shown before "Show all". */
const FIRST_ATTENTION = 5

export function AdminOverviewPage() {
  const { o, error } = useOverview()
  if (!o) return error ? <OverviewFailed error={error} /> : <Loading />
  return (
    <>
      {!!error && <LastFigures error={error} className="mb-4" />}
      <Overview o={o} />
    </>
  )
}

/**
 * The overview reads Solana, Bitrefill and the database together, and fails if any of them does. Stop sales needs only
 * the database, and it is the first step in an incident (deploy/RUNBOOK.md), so it is offered here too.
 */
function OverviewFailed({ error }: { error: unknown }) {
  const setSales = useSetSales()
  const shop = dataOf(useShopStatus())
  return (
    <AdminPage title="Overview">
      <p role="alert" className="font-medium text-bad">{errorMessage(error)}</p>
      {shop && (
        <div className="flex flex-col items-start gap-3">
          <p className="text-ink-soft">Sales controls still work.</p>
          <ShopControls salesStopped={shop.reason === "stopped"} paused={shop.reason === "paused"} onSales={setSales} />
        </div>
      )}
    </AdminPage>
  )
}

export function Loading() {
  return (
    <div className="flex flex-col gap-8" aria-busy="true" aria-label="Loading">
      <div className="skeleton h-12 w-56 rounded-full" />
      <div className="skeleton h-40 rounded-[1.75rem]" />
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        {[0, 1, 2, 3].map((i) => <div key={i} className="skeleton h-32 rounded-[1.75rem]" />)}
      </div>
      <div className="skeleton h-56 rounded-[1.75rem]" />
    </div>
  )
}

function Overview({ o }: { o: AdminOverview }) {
  const owner = useOwner(o)
  const [funding, setFunding] = useState<KeyRole>()
  const average = liveAverage(o.stats)
  const fundKey = o.keys.find((k) => k.role === funding)
  return (
    <AdminPage
      title="Overview"
      body={average !== undefined && (
        <>
          Lucky buyers paid <b className="text-ink">{average.toFixed(1)}%</b> over {o.stats.luckySettled}{" "}
          draws (target 105.6%).
        </>
      )}
      actions={<ShopSwitch o={o} owner={owner} />}
    >
      <OwnerBanner o={o} owner={owner} />
      <NeedsYou o={o} onFund={setFunding} />
      <Figures o={o} />
      <Headroom o={o} />
      {fundKey && (
        <KeySheet
          k={fundKey}
          move={funding && "fund"}
          owner={owner}
          ownerAddress={o.program.owner}
          onClose={() => setFunding(undefined)}
        />
      )}
    </AdminPage>
  )
}

function NeedsYou({ o, onFund }: { o: AdminOverview; onFund: (role: KeyRole) => void }) {
  const items = attention(o)
  const p = o.purchases
  const [all, setAll] = useState(false)
  const shown = all ? p.attention : p.attention.slice(0, FIRST_ATTENTION)
  const clear = items.length === 0 && p.attentionTotal === 0
  return (
    <Section id="needs-you" title="Needs you">
      <div className="card flex flex-col gap-3 p-4 sm:p-5">
        {clear && (
          <p className="flex items-center gap-3 rounded-[1.25rem] bg-good-soft p-4 font-medium text-good">
            <CircleCheck size={20} aria-hidden="true" />All clear. Nothing needs you.
          </p>
        )}
        {items.length > 0 && (
          <ul className="flex flex-col gap-2">
            {items.map((i) => <Item key={i.id} i={i} onFund={onFund} />)}
          </ul>
        )}
        {p.attentionTotal > 0 && (
          <div className="flex flex-col gap-3 pt-1">
            <p className="px-1 text-sm font-semibold">
              {p.attentionTotal === 1 ? "1 purchase needs" : `${p.attentionTotal} purchases need`} a look
              {p.attentionTotal > p.attention.length && (
                <span className="font-normal text-muted">, oldest {p.attention.length} here</span>
              )}
            </p>
            <ul className="flex flex-col gap-2">
              {shown.map((a) => <AttentionRow key={a.id} a={a} />)}
            </ul>
            {p.attention.length > FIRST_ATTENTION && (
              <Button variant="soft" size="sm" className="self-start" onClick={() => setAll(!all)}>
                {all ? "Show fewer" : `Show all ${p.attention.length}`}
              </Button>
            )}
          </div>
        )}
      </div>
    </Section>
  )
}

function Item({ i, onFund }: { i: AttentionItem; onFund: (role: KeyRole) => void }) {
  const bad = i.tone === "bad"
  const a = i.action
  const Icon = bad ? CircleAlert : TriangleAlert
  return (
    <li
      className={`flex flex-col gap-3 rounded-[1.25rem] p-4 sm:flex-row sm:items-center ${
        bad ? "bg-bad-soft" : "bg-warn-soft"
      }`}
    >
      <p className="flex flex-1 items-start gap-3 font-medium text-ink">
        <Icon size={20} className={`mt-0.5 shrink-0 ${bad ? "text-bad" : "text-warn"}`} aria-hidden="true" />
        {i.text}
      </p>
      {a?.kind === "fund" && (
        <Button size="sm" className="self-start sm:self-auto" onClick={() => onFund(a.role)}>
          Fund
        </Button>
      )}
      {a?.kind === "link" && (
        <Link
          href={a.href}
          className={buttonVariants({ size: "sm", variant: "light", className: "self-start sm:self-auto" })}
        >
          {a.label}
        </Link>
      )}
    </li>
  )
}

/** The four numbers to know, each a way into its page. */
function Figures({ o }: { o: AdminOverview }) {
  const r = o.reserve
  const short = r.customers < 0
  return (
    <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
      <Figure href="/admin/money" label="Reserve, free" value={<Money micro={r.free} />} dark>
        Up to {usd(r.maxCashback)} back a card
      </Figure>
      <Figure href="/admin/money" label="Proceeds" value={<Money micro={r.proceeds} />}>
        Held by the repay cap
      </Figure>
      <Figure href="/admin/users" label="Customers hold" value={usd(r.customers)} bad={short}>
        Vault {usd(r.held)}
      </Figure>
      <Figure href="/admin/purchases" label="Last 24 hours" value={`${o.purchases.today} bought`}>
        {o.purchases.deliveredToday} delivered
      </Figure>
    </div>
  )
}

function Figure({ href, label, value, children, dark = false, bad = false }: {
  href: string
  label: string
  value: ReactNode
  children: ReactNode
  dark?: boolean
  bad?: boolean
}) {
  return (
    <Link
      href={href}
      className={`group relative flex flex-col overflow-hidden rounded-[1.75rem] p-5 transition-shadow sm:p-6 ${
        dark
          ? "bg-ink text-white shadow-card"
          : "bg-white shadow-card hover:shadow-[0_0_0_1.5px_var(--color-line),var(--shadow-card)]"
      }`}
    >
      {dark && <div className="blob -top-16 -right-12 size-40 bg-lilac opacity-50" aria-hidden="true" />}
      <span className={`relative flex items-center justify-between text-sm ${dark ? "text-white/70" : "text-muted"}`}>
        {label}
        <ArrowUpRight
          size={16}
          className="opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
          aria-hidden="true"
        />
      </span>
      <span
        className={`font-display relative mt-2 text-[28px] leading-none font-extrabold tracking-[-0.02em] sm:text-4xl ${
          bad ? "text-bad" : ""
        }`}
      >
        {value}
      </span>
      <span className={`relative mt-2 text-sm ${dark ? "text-white/65" : "text-muted"}`}>{children}</span>
    </Link>
  )
}

/** How close each limit is, and how full each of our keys is: amber at 80% of a limit, or under a key's alert line. */
function Headroom({ o }: { o: AdminOverview }) {
  const use = (used: number, cap: number) => ({
    value: cap > 0 ? used / cap : 1,
    warn: cap <= 0 || used >= cap * NEAR_LIMIT
  })
  const rows: ReadonlyArray<
    { label: string; text: ReactNode; value: number; warn: boolean; mark?: number; href: string }
  > = [
    ...o.keys.map((k) => {
      const { low, fill } = keyFill(k)
      const show = amountText(k)
      return {
        label: k.role === "feePayer" ? "Fee payer" : "Pay Wallet float",
        text: (
          <>
            <b className="text-ink">{show(k.balance)}</b> · alert under {show(k.alertBelow)}
          </>
        ),
        value: fill,
        warn: low,
        mark: 0.25,
        href: `/admin/money#${k.role === "feePayer" ? "fee-payer" : "pay-wallet"}`
      }
    }),
    {
      label: "Repaid + advanced today",
      text: (
        <>
          <b className="text-ink">{usd(o.repay.repaidToday)}</b> of {usd(o.repay.dailyCap)}
        </>
      ),
      ...use(o.repay.repaidToday, o.repay.dailyCap),
      href: "/admin/money#repay"
    },
    {
      label: "Paying address, 24 hours",
      text: (
        <>
          <b className="text-ink">{usd(o.paying.daily)}</b> of {usd(o.paying.limits.daily)}
        </>
      ),
      ...use(o.paying.daily, o.paying.limits.daily),
      href: "/admin/money#limits"
    },
    {
      label: "Paying address, 30 days",
      text: (
        <>
          <b className="text-ink">{usd(o.paying.monthly)}</b> of {usd(o.paying.limits.monthly)}
        </>
      ),
      ...use(o.paying.monthly, o.paying.limits.monthly),
      href: "/admin/money#limits"
    },
    {
      label: "Busiest Checkout Email, cards today",
      text: (
        <>
          <b className="text-ink">{o.checkout.busiest.orders}</b> of {o.checkout.limits.orders}
        </>
      ),
      ...use(o.checkout.busiest.orders, o.checkout.limits.orders),
      href: "/admin/money#limits"
    }
  ]
  return (
    <Section id="headroom" title="Headroom" body="Our keys, and how close each limit is.">
      <div className="card grid gap-x-10 gap-y-5 p-6 sm:p-7 md:grid-cols-2">
        {rows.map((r) => (
          <Link key={r.label} href={r.href} className="group flex flex-col gap-2 rounded-xl">
            <p className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-sm">
              <span className="font-medium text-ink-soft group-hover:text-ink">{r.label}</span>
              <span className="text-muted">{r.text}</span>
            </p>
            <Bar value={r.value} tone={r.warn ? "warn" : "good"} {...(r.mark !== undefined ? { mark: r.mark } : {})} />
          </Link>
        ))}
      </div>
    </Section>
  )
}
