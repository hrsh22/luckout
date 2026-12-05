"use client"

import { CashbackCapSheet } from "@/components/admin/cashback-cap"
import { ShopControls, ValueSheet } from "@/components/admin/controls"
import { LookupsCard } from "@/components/admin/lookups"
import { OwnerBanner, useOwner } from "@/components/admin/owner"
import { PurchasesCard } from "@/components/admin/purchases"
import { FundReserveSheet, WithdrawSheet } from "@/components/admin/reserve"
import { AddressLink, AdminTabs, Bar, LastFigures, sol } from "@/components/admin/shared"
import { UndeliveredList } from "@/components/admin/undelivered"
import { UpgradeSheet } from "@/components/admin/upgrade"
import { shortAccount } from "@/components/avatar"
import { Money } from "@/components/money"
import { SignInCard } from "@/components/sign-in-card"
import { NoPage } from "@/components/site-chrome"
import { Button } from "@/components/ui/button"
import { Sheet } from "@/components/ui/sheet"
import { errorMessage, failure, mutate } from "@/lib/api"
import { liveAverage } from "@/lib/chain"
import { capText, maxCashbackAt } from "@/lib/cashback-cap"
import { dollars, toMicro, usd } from "@/lib/format"
import { dataOf, orIdle, readFamily, useIsAdmin, useShopStatus } from "@/lib/queries"
import { useSession } from "@/lib/session"
import type { AdminOverview, ShopStatus } from "@luckout/api"
import { useAtomValue } from "@effect/atom-react"
import { Fuel, Pause, Plus, ShieldCheck, Wallet } from "lucide-react"
import { type ReactNode, useState } from "react"
import { toast } from "sonner"

// The admin panel (/admin). The server only answers whitelisted accounts, and everyone else sees the ordinary
// "No page here". Money never moves through the server: the reserve, Proceeds, the pause and the program's settings
// are transactions the owner's own wallet signs (components/admin/owner.tsx). Stop sales and Retry are the server's.

const overview = readFamily((_token: string) => (c) => c.admin.overview(), { every: () => 15_000, keys: { admin: [] } })

export function AdminPanel() {
  const { accountId, token, ready } = useSession()
  const q = useAtomValue(orIdle(token && overview(token)))
  const o = dataOf(q)
  const error = failure(q)
  // Read alongside the overview, not after it: the shop's status needs only our database (the program's pause is
  // read if Solana answers), so Stop sales can be offered when the overview fails.
  const shop = useShopStatus()
  const isAdmin = useIsAdmin(token)

  if (ready && !accountId) return <SignInCard title="Sign in to continue" />
  if ((error as { _tag?: string } | undefined)?._tag === "NotFound") return <NoPage />
  if (!o) return error ? <OverviewFailed error={error} shop={isAdmin ? dataOf(shop) : undefined} /> : <Loading />
  // A failed poll keeps the last figures (and any open sheet) on screen; the next poll tries again.
  return (
    <>
      {!!error && <LastFigures error={error} className="mb-4" />}
      <Dashboard o={o} />
    </>
  )
}

/**
 * The overview reads Solana, Bitrefill and the database together, and fails if any of them does. Stop sales needs only
 * the database, and it is the first step in an incident (deploy/RUNBOOK.md), so it is offered here too.
 */
function OverviewFailed({ error, shop }: { error: unknown; shop: ShopStatus | undefined }) {
  const setSales = useSetSales()
  return (
    <div className="flex flex-col gap-6">
      <AdminTabs />
      <p role="alert" className="font-medium text-bad">{errorMessage(error)}</p>
      {shop && (
        <div className="flex flex-col items-start gap-3">
          <p className="text-ink-soft">Sales controls still work.</p>
          <ShopControls salesStopped={shop.reason === "stopped"} paused={shop.reason === "paused"} onSales={setSales} />
        </div>
      )}
    </div>
  )
}

/** Stops or restarts new purchases on the server (any admin, no wallet), then re-reads what shows it. */
function useSetSales() {
  const { token } = useSession()
  return async (open: boolean) => {
    try {
      await mutate({ admin: [], shopStatus: [] }, (c) => c.admin.sales({ payload: { open } }), token)
      toast.success(open ? "Sales restarted" : "Sales stopped")
    } catch (e) {
      toast.error(errorMessage(e))
    }
  }
}

function Loading() {
  return (
    <div className="flex flex-col gap-6" aria-busy="true" aria-label="Loading">
      <div className="skeleton h-14 w-56 rounded-full" />
      <div className="grid gap-4 lg:grid-cols-3">
        <div className="skeleton h-64 rounded-[2.25rem] lg:col-span-2" />
        <div className="skeleton h-64 rounded-[2.25rem]" />
      </div>
      <div className="grid gap-4 md:grid-cols-3">
        {[0, 1, 2].map((i) => <div key={i} className="skeleton h-52 rounded-[1.75rem]" />)}
      </div>
    </div>
  )
}

type Open =
  | "fund"
  | "withdraw-reserve"
  | "withdraw-proceeds"
  | "pause"
  | "cap"
  | "repay"
  | "min-lucky"
  | "operator"
  | "pay-wallet"
  | "owner"
  | "guardian"
  | "verifier"
  | "upgrade"

function Dashboard({ o }: { o: AdminOverview }) {
  const owner = useOwner(o)
  const [open, setOpen] = useState<Open>()
  const setSales = useSetSales()
  const close = () => setOpen(undefined)
  const show = (what: Open) => owner.asOwner(() => setOpen(what))
  const average = liveAverage(o.stats)
  const amountSheet = { kind: "amount" as const, onClose: close }

  return (
    <div className="flex flex-col gap-10">
      <header className="flex flex-wrap items-end justify-between gap-5">
        <div>
          <AdminTabs />
          <p className="mt-4 flex flex-wrap items-center gap-2 text-sm text-muted">
            <span className="pill bg-white! text-ink">
              <ShieldCheck size={14} aria-hidden="true" />Admin
            </span>
            <span
              className={`pill ${o.cluster === "mainnet" ? "bg-bad-soft! text-bad" : "bg-gold-soft! text-gold-ink"}`}
            >
              {o.cluster}
            </span>
            {owner.wallet && <span className="pill bg-white!">Owner: {owner.wallet.standardWallet.name}</span>}
          </p>
          <h1 className="font-display mt-3 text-5xl leading-[0.95] font-extrabold tracking-[-0.03em] sm:text-[64px]">
            Control room
          </h1>
          {average !== undefined && (
            <p className="mt-2 text-ink-soft">
              Lucky buyers paid <b className="text-ink">{average.toFixed(1)}%</b> over {o.stats.luckySettled}{" "}
              draws (target 105.6%).
            </p>
          )}
        </div>
        <ShopControls
          salesStopped={o.salesStopped}
          paused={o.program.paused}
          onSales={setSales}
          onPause={show("pause")}
          onResume={owner.asOwner(() =>
            void owner.sign(
              { _tag: "set_paused", paused: false },
              "Resuming the program",
              "The program takes new purchases again"
            )
          )}
        />
      </header>

      <OwnerBanner o={o} owner={owner} />

      <section className="grid gap-4 lg:grid-cols-3">
        <div className="relative overflow-hidden rounded-[2.25rem] bg-ink p-8 text-white lg:col-span-2">
          <div className="blob -top-24 -right-16 size-72 bg-lilac opacity-50" aria-hidden="true" />
          <div className="blob -bottom-32 left-24 size-64 bg-gold opacity-30" aria-hidden="true" />
          <div className="relative flex h-full flex-col">
            <p className="text-white/70">Cashback Reserve, free</p>
            <p className="font-display mt-1 text-6xl leading-none font-extrabold tracking-[-0.03em]">
              <Money micro={o.reserve.free} />
            </p>
            <p className="mt-3 text-sm text-white/65">
              {usd(o.reserve.locked)} locked · max {usd(o.reserve.maxCashback)}{" "}
              back per card ({capText(o.reserve.cashbackCap)}) · smallest Lucky Checkout{" "}
              {usd(o.reserve.minLuckyCheckout)}
            </p>
            <div className="mt-auto flex flex-wrap gap-2 pt-8">
              <Button variant="gold" onClick={show("fund")}>
                <Plus />Fund
              </Button>
              <Button
                variant="onColor"
                className="text-white!"
                disabled={!o.reserve.free}
                onClick={show("withdraw-reserve")}
              >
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
            <Money micro={o.reserve.proceeds} />
          </p>
          <p className="mt-2 text-sm text-muted">Card prices held back by the daily repay cap.</p>
          <p className={`mt-4 text-sm ${o.reserve.customers < 0 ? "font-semibold text-bad" : "text-muted"}`}>
            {o.reserve.customers < 0
              ? `The Vault holds ${usd(o.reserve.held)}, less than reserve + Proceeds. Pause and investigate now.`
              : `Customers hold ${usd(o.reserve.customers)}. Vault total ${usd(o.reserve.held)}.`}
          </p>
          <div className="mt-auto pt-6">
            <Button variant="soft" disabled={!o.reserve.proceeds} onClick={show("withdraw-proceeds")}>Withdraw</Button>
          </div>
        </div>
      </section>

      <section className="flex flex-col gap-4">
        <h2 className="font-display text-3xl font-extrabold">Paying Bitrefill</h2>
        <div className="grid gap-4 md:grid-cols-3">
          <RepayCard r={o.repay} onChange={show("repay")} />
          {o.keys.map((k) => <KeyTile key={k.role} k={k} />)}
        </div>
        <LimitsCard o={o} />
        <UndeliveredList cards={o.undelivered} />
      </section>

      <section className="flex flex-col gap-4">
        <h2 className="font-display text-3xl font-extrabold">Bitrefill price lookups</h2>
        <LookupsCard />
      </section>

      <section className="grid items-start gap-4 lg:grid-cols-[1fr_1.25fr]">
        <ProgramCard
          o={o}
          onOperator={show("operator")}
          onPayWallet={show("pay-wallet")}
          onOwner={show("owner")}
          onGuardian={show("guardian")}
          onRemoveGuardian={owner.asOwner(() =>
            void owner.sign(
              { _tag: "set_guardian", guardian: null },
              "Removing the guardian",
              "The guardian can no longer pause"
            )
          )}
          onVerifier={show("verifier")}
          onRemoveVerifier={owner.asOwner(() =>
            void owner.sign(
              { _tag: "set_verifier", verifier: null },
              "Removing the verifier",
              "Settles and advances no longer need it"
            )
          )}
          onUpgrade={show("upgrade")}
        />
        <PurchasesCard p={o.purchases} />
      </section>

      <FundReserveSheet open={open === "fund"} onClose={close} owner={owner} />
      <CashbackCapSheet open={open === "cap"} onClose={close} o={o} owner={owner} />
      <WithdrawSheet
        open={open === "withdraw-reserve"}
        onClose={close}
        title="Withdraw from the reserve"
        available={o.reserve.free}
        to={[{ id: "owner", label: `the owner's USDC account (${shortAccount(o.program.owner)})` }]}
        preview={(m) => {
          const after = o.reserve.free - m
          return `Free reserve after: ${usd(after)}. Most cashback per card: ${
            usd(maxCashbackAt(o.reserve.cashbackCap, after))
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
        available={o.reserve.proceeds}
        to={[
          { id: "owner", label: `the owner's USDC account (${shortAccount(o.program.owner)})` },
          { id: "payWallet", label: "the Pay Wallet, as float" }
        ]}
        preview={() => "Only Proceeds move; customers' Balances and the reserve stay where they are."}
        onWithdraw={(m, to) =>
          owner.sign(
            { _tag: "withdraw_proceeds", amount: m, to },
            `Withdrawing ${usd(m)} of Proceeds`,
            `${usd(m)} sent to ${to === "owner" ? "the owner" : "the Pay Wallet"}`
          )}
      />
      <Sheet open={open === "pause"} onOpenChange={(v) => !v && close()} title="Pause the program?">
        <div className="flex flex-col gap-5">
          <ul className="flex flex-col gap-2 text-ink-soft">
            <li>New Checkouts are refused; admitted ones still settle and draw.</li>
            <li>Deposits, withdrawals and Reclaims keep working.</li>
            <li>
              <b className="text-ink">Stop sales</b> is the soft stop, no wallet needed.
            </li>
          </ul>
          <Button
            size="lg"
            variant="danger"
            onClick={async () => {
              close()
              await owner.sign({ _tag: "set_paused", paused: true }, "Pausing the program", "The program is paused")
            }}
          >
            <Pause />Pause the program
          </Button>
        </div>
      </Sheet>
      <ValueSheet
        {...amountSheet}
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
        {...amountSheet}
        open={open === "min-lucky"}
        title="Smallest Lucky Checkout"
        description="A Checkout's Lucky Amounts must total at least this. The margin covers the Draw fee from about $0.65."
        label="Lucky Amount per Checkout, at least"
        initial={dollars(o.reserve.minLuckyCheckout)}
        save={(v) => `Set it to ${usd(toMicro(v))}`}
        onSave={(v) =>
          owner.sign(
            { _tag: "set_min_lucky_checkout", amount: toMicro(v) },
            "Saving the smallest Lucky Checkout",
            `Smallest Lucky Checkout: ${usd(toMicro(v))}`
          )}
      />
      <ValueSheet
        kind="address"
        open={open === "operator"}
        onClose={close}
        title="Change the operator"
        description="Then set SOLANA_OPERATOR_SECRET_KEY on the server right away: nothing is admitted or settled until you do."
        label="New operator's address"
        problem={(v) =>
          v === o.program.owner || v === o.program.pendingOwner
            ? "The owner can't be the operator"
            : v === o.program.operator
            ? "That's the operator now"
            : undefined}
        save={(v) => `Make ${shortAccount(v)} the operator`}
        onSave={(v) =>
          owner.sign(
            { _tag: "set_operator", operator: v },
            "Changing the operator",
            `${shortAccount(v)} is the operator now`
          )}
      />
      <ValueSheet
        kind="address"
        open={open === "pay-wallet"}
        onClose={close}
        title="Change the Pay Wallet"
        description="Bitrefill must tag the address first. Then set SOLANA_PAY_WALLET_SECRET_KEY on the server: no card is paid until you do."
        label="New Pay Wallet's address"
        save={(v) => `Make ${shortAccount(v)} the Pay Wallet`}
        onSave={(v) =>
          owner.sign(
            { _tag: "set_pay_wallet", payWallet: v },
            "Changing the Pay Wallet",
            `${shortAccount(v)} is the Pay Wallet now`
          )}
      />
      <ValueSheet
        kind="address"
        open={open === "guardian"}
        onClose={close}
        title={o.program.guardian ? "Change the guardian" : "Name a guardian"}
        description="Can only pause; only the owner resumes. Keep its key off the server."
        label="Guardian's address"
        problem={(v) => v === o.program.guardian ? "That's the guardian now" : undefined}
        save={(v) => `Make ${shortAccount(v)} the guardian`}
        onSave={(v) =>
          owner.sign(
            { _tag: "set_guardian", guardian: v },
            "Naming the guardian",
            `${shortAccount(v)} can pause the program now`
          )}
      />
      <ValueSheet
        kind="address"
        open={open === "verifier"}
        onClose={close}
        title={o.program.verifier ? "Change the verifier" : "Name a verifier"}
        description="It must also sign every settle that repays the Pay Wallet, and every advance. Set it up on Cloudflare first (deploy/README.md)."
        label="Verifier's address"
        problem={(v) => v === o.program.verifier ? "That's the verifier now" : undefined}
        save={(v) => `Make ${shortAccount(v)} the verifier`}
        onSave={(v) =>
          owner.sign(
            { _tag: "set_verifier", verifier: v },
            "Naming the verifier",
            `${shortAccount(v)} co-signs repayments now`
          )}
      />
      <UpgradeSheet open={open === "upgrade"} onClose={close} owner={owner} />
      <ValueSheet
        kind="address"
        open={open === "owner"}
        onClose={close}
        title="Transfer ownership"
        description="Nothing changes until the new owner accepts here from its own wallet."
        label="New owner's address"
        problem={(v) =>
          v === o.program.owner
            ? "That's the owner now"
            : v === o.program.operator
            ? "The operator can't own the program"
            : undefined}
        save={(v) => `Propose ${shortAccount(v)}`}
        onSave={(v) =>
          owner.sign(
            { _tag: "propose_owner", newOwner: v },
            `Proposing ${shortAccount(v)}`,
            `${shortAccount(v)} can now accept ownership`
          )}
      />
    </div>
  )
}

/** The monitor warns at 80% of the cap (ADR-0015). */
function RepayCard({ r, onChange }: { r: AdminOverview["repay"]; onChange: () => void }) {
  const used = r.dailyCap > 0 ? r.repaidToday / r.dailyCap : 1
  return (
    <div className="card flex flex-col p-6">
      <p className="flex items-center gap-2 font-semibold">
        <Wallet size={18} className="text-muted" aria-hidden="true" />Repaid + advanced today (UTC)
      </p>
      <p className="font-display mt-5 text-4xl font-extrabold tracking-[-0.02em]">
        {usd(r.repaidToday)} <span className="text-lg font-bold text-muted">of {usd(r.dailyCap)}</span>
      </p>
      <div className="mt-3">
        <Bar value={used} tone={used >= 0.8 ? "warn" : "good"} />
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
      <Button size="sm" variant={used >= 0.8 ? "primary" : "soft"} className="mt-5 self-start" onClick={onChange}>
        Change the cap
      </Button>
    </div>
  )
}

const KEY_COPY = {
  feePayer: { label: "Fee payer", purpose: "Pays all fees and rent. SOL only." },
  payWallet: { label: "Pay Wallet float", purpose: "Pays Bitrefill invoices. Refunds owed come out first." }
} as const

function KeyTile({ k }: { k: AdminOverview["keys"][number] }) {
  const [balance, line] = [BigInt(k.balance), BigInt(k.alertBelow)]
  const low = balance < line
  // The bar is full at four times the alert line, so the line sits at a quarter.
  const fill = line > 0n ? Number((balance * 1000n) / (line * 4n)) / 1000 : 1
  const show = (v: string) => k.role === "feePayer" ? `${sol(v)} SOL` : usd(v)
  return (
    <div className="card flex flex-col p-6">
      <div className="flex items-center justify-between gap-3">
        <p className="flex items-center gap-2 font-semibold">
          <Fuel size={18} className="text-muted" aria-hidden="true" />
          {KEY_COPY[k.role].label}
        </p>
        <span className={`pill ${low ? "bg-warn-soft! text-warn" : "bg-good-soft! text-good"}`}>
          {low ? "Low" : "OK"}
        </span>
      </div>
      <p className="mt-1 text-sm text-muted">{KEY_COPY[k.role].purpose}</p>
      <p className="font-display mt-5 text-4xl font-extrabold tracking-[-0.02em]">{show(k.balance)}</p>
      <div className="relative mt-3">
        <Bar value={fill} tone={low ? "warn" : "good"} />
        <span className="absolute top-[-3px] left-1/4 h-3.5 w-0.5 rounded-full bg-ink/30" aria-hidden="true" />
      </div>
      <p className="mt-2 text-xs text-muted">Alert under {show(k.alertBelow)}</p>
      <p className="mt-1 text-xs text-muted">
        Send {k.role === "feePayer" ? "SOL" : "USDC on Solana"} to <AddressLink address={k.address} full />
      </p>
      {/* USDC sent to the token account's own address can be stranded: an exchange would make it a USDC account of its own. */}
      {k.usdcAccount && (
        <p className="mt-1 text-xs text-muted">
          USDC account (never send here): <AddressLink address={k.usdcAccount} />
        </p>
      )}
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
              <Bar value={r.cap > 0 ? r.used / r.cap : 0} tone={r.used >= r.cap * 0.8 ? "warn" : "good"} />
            </div>
          ))}
        </div>
      ))}
    </div>
  )
}

/** The program's keys and accounts, each linked to Solana Explorer, and the owner's rarer changes. */
function ProgramCard(
  { o, onOperator, onPayWallet, onOwner, onGuardian, onRemoveGuardian, onVerifier, onRemoveVerifier, onUpgrade }: {
    o: AdminOverview
    onOperator: () => void
    onPayWallet: () => void
    onOwner: () => void
    onGuardian: () => void
    onRemoveGuardian: () => void
    onVerifier: () => void
    onRemoveVerifier: () => void
    onUpgrade: () => void
  }
) {
  const p = o.program
  const rows: ReadonlyArray<[string, string | undefined]> = [
    ["Program", p.id],
    ["Owner", p.owner],
    ["Proposed owner", p.pendingOwner],
    ["Operator", p.operator],
    ["Guardian (pause only)", p.guardian],
    ["Verifier (co-signs repayments)", p.verifier],
    ["Pay Wallet's USDC", p.payWallet],
    ["Vault", p.vault],
    ["USDC", p.usdcMint]
  ]
  return (
    <div className="card flex flex-col gap-6 p-7">
      <div>
        <h2 className="font-display text-3xl font-extrabold">Program</h2>
        <p className="mt-1 text-ink-soft">{p.paused ? "Paused: no new Checkouts." : "Running."}</p>
      </div>
      <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[max-content_1fr]">
        {rows.filter(([, v]) => v).map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-muted">{k}</dt>
            <dd className="min-w-0">
              <AddressLink address={v!} />
            </dd>
          </div>
        ))}
      </dl>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="light" onClick={onOperator}>Change the operator</Button>
        <Button size="sm" variant="light" onClick={onPayWallet}>Change the Pay Wallet</Button>
        <Button size="sm" variant="light" onClick={onOwner}>Transfer ownership</Button>
        <Button size="sm" variant="light" onClick={onGuardian}>
          {p.guardian ? "Change the guardian" : "Name a guardian"}
        </Button>
        {p.guardian && <Button size="sm" variant="light" onClick={onRemoveGuardian}>Remove the guardian</Button>}
        <Button size="sm" variant="light" onClick={onVerifier}>
          {p.verifier ? "Change the verifier" : "Name a verifier"}
        </Button>
        {p.verifier && <Button size="sm" variant="light" onClick={onRemoveVerifier}>Remove the verifier</Button>}
        <Button size="sm" variant="light" onClick={onUpgrade}>Upgrade the program</Button>
      </div>
    </div>
  )
}
