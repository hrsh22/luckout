"use client"

import { useOverview } from "@/components/admin/data"
import { type Owner, useOwner } from "@/components/admin/owner"
import { AppNav } from "@/components/app-nav"
import { Avatar, shortAccount } from "@/components/avatar"
import { Mark } from "@/components/brand"
import { SignInCard } from "@/components/sign-in-card"
import { NoPage, SiteFooter } from "@/components/site-chrome"
import { Button } from "@/components/ui/button"
import { needsYouCount } from "@/lib/admin-attention"
import { errorMessage } from "@/lib/api"
import { useAdminCheck } from "@/lib/queries"
import { useSession } from "@/lib/session"
import type { AdminOverview } from "@luckout/api"
import {
  ArrowLeft,
  Landmark,
  LayoutDashboard,
  type LucideIcon,
  MessagesSquare,
  ReceiptText,
  Settings2,
  Store,
  Users,
  Wallet
} from "lucide-react"
import Link from "next/link"
import { usePathname } from "next/navigation"

// The admin panel's frame: a sidebar on laptops, a top bar with the sections in a row on phones. Only an account the
// server says is an admin (/admin/me) sees it; everyone else gets the shop's own "No page here", so the panel reads as
// any missing page.

interface Section {
  readonly href: string
  readonly label: string
  readonly icon: LucideIcon
  /** What waits there, for the badge. */
  readonly count?: (o: AdminOverview) => number
}

const SECTIONS: ReadonlyArray<Section> = [
  { href: "/admin", label: "Overview", icon: LayoutDashboard, count: needsYouCount },
  { href: "/admin/money", label: "Money", icon: Landmark },
  { href: "/admin/purchases", label: "Purchases", icon: ReceiptText, count: (o) => o.purchases.attentionTotal },
  { href: "/admin/users", label: "Users", icon: Users },
  { href: "/admin/chats", label: "Chats", icon: MessagesSquare },
  { href: "/admin/settings", label: "Settings", icon: Settings2 }
]

export function AdminShell({ children }: { children: React.ReactNode }) {
  const { accountId, token, ready } = useSession()
  const { admin, error, retry } = useAdminCheck(token)
  if (ready && !accountId) {
    return (
      <ShopFrame>
        <SignInCard title="Sign in to continue" body="Sign in with your admin account." />
      </ShopFrame>
    )
  }
  if (admin === false) {
    return (
      <ShopFrame>
        <NoPage />
      </ShopFrame>
    )
  }
  if (admin === undefined && error) {
    return (
      <div className="grid min-h-dvh place-items-center p-6">
        <div className="flex max-w-sm flex-col items-center gap-4 text-center">
          <Mark className="size-10" />
          <p role="alert" className="font-medium text-bad">{errorMessage(error)}</p>
          <Button variant="light" onClick={retry}>Try again</Button>
        </div>
      </div>
    )
  }
  if (!admin) {
    return (
      <div className="grid min-h-dvh place-items-center" aria-busy="true" aria-label="Loading">
        <Mark className="size-10 animate-pulse" />
      </div>
    )
  }
  return <Frame>{children}</Frame>
}

/** What a missing page looks like in the shop, for anyone who isn't an admin. */
function ShopFrame({ children }: { children: React.ReactNode }) {
  return (
    <div className="relative flex min-h-dvh flex-col">
      <AppNav />
      <main
        id="main"
        className="relative mx-auto flex w-full max-w-[1240px] flex-1 flex-col px-4 pt-8 pb-16 sm:px-10 sm:pt-10"
      >
        {children}
      </main>
      <SiteFooter compact />
    </div>
  )
}

function Frame({ children }: { children: React.ReactNode }) {
  const { o } = useOverview()
  const path = usePathname()
  const current = (href: string) => href === "/admin" ? path === href : path === href || path.startsWith(`${href}/`)
  return (
    <div className="min-h-dvh lg:flex">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:top-4 focus:left-4 focus:z-50 focus:rounded-full focus:bg-white focus:px-4 focus:py-2"
      >
        Skip to content
      </a>

      <div className="hidden w-64 shrink-0 border-r border-line bg-white/75 lg:block">
        <aside className="sticky top-0 flex h-dvh flex-col gap-7 overflow-y-auto px-4 py-6">
          <Link href="/admin" className="flex items-center gap-2.5 px-2">
            <Mark className="size-8" />
            <span className="font-display text-[22px] leading-none font-extrabold">luckout</span>
            <span className="rounded-full bg-ink px-2 py-0.5 text-[11px] font-bold tracking-wide text-white uppercase">
              Admin
            </span>
          </Link>
          <nav aria-label="Admin" className="flex flex-col gap-1">
            {SECTIONS.map((s) => {
              const on = current(s.href)
              const n = o && s.count ? s.count(o) : 0
              return (
                <Link
                  key={s.href}
                  href={s.href}
                  aria-current={on ? "page" : undefined}
                  className={`flex h-11 items-center gap-3 rounded-2xl px-3 text-[15px] font-medium transition-colors ${
                    on ? "bg-ink text-white" : "text-ink-soft hover:bg-soft hover:text-ink"
                  }`}
                >
                  <s.icon size={18} aria-hidden="true" className={on ? "" : "text-muted"} />
                  {s.label}
                  {n > 0 && <Count n={n} on={on} />}
                </Link>
              )
            })}
          </nav>
          <div className="mt-auto flex flex-col gap-3">
            {o && <Status o={o} />}
            <Link
              href="/shop"
              className="flex h-10 items-center gap-2 rounded-2xl px-3 text-sm font-medium text-muted transition-colors hover:bg-soft hover:text-ink"
            >
              <ArrowLeft size={16} aria-hidden="true" />Back to the shop
            </Link>
            <Me />
          </div>
        </aside>
      </div>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 border-b border-line bg-canvas/85 backdrop-blur-xl lg:hidden">
          <div className="flex items-center gap-2 px-4 pt-3 pb-2 sm:px-8">
            <Link href="/admin" className="flex items-center gap-2">
              <Mark className="size-7" />
              <span className="font-display text-lg font-extrabold">Admin</span>
            </Link>
            {o && <Network cluster={o.cluster} />}
            <span className="ml-auto" />
            {o && <OwnerChip o={o} />}
            <Link
              href="/shop"
              aria-label="Back to the shop"
              className="grid size-9 place-items-center rounded-full bg-white text-ink-soft shadow-[inset_0_0_0_1.5px_var(--color-line)]"
            >
              <Store size={16} aria-hidden="true" />
            </Link>
          </div>
          <nav aria-label="Admin" className="flex gap-1.5 overflow-x-auto px-4 pb-3 [scrollbar-width:none] sm:px-8">
            {SECTIONS.map((s) => {
              const on = current(s.href)
              const n = o && s.count ? s.count(o) : 0
              return (
                <Link
                  key={s.href}
                  href={s.href}
                  aria-current={on ? "page" : undefined}
                  className={`flex h-9 shrink-0 items-center gap-1.5 rounded-full px-3.5 text-sm font-medium transition-colors ${
                    on ? "bg-ink text-white" : "bg-white/80 text-ink-soft hover:text-ink"
                  }`}
                >
                  <s.icon size={15} aria-hidden="true" />
                  {s.label}
                  {n > 0 && <Count n={n} on={on} />}
                </Link>
              )
            })}
          </nav>
        </header>
        <main
          id="main"
          className="mx-auto flex w-full max-w-[1160px] flex-1 flex-col px-4 pt-6 pb-16 sm:px-8 lg:px-12 lg:pt-10"
        >
          {children}
        </main>
      </div>
    </div>
  )
}

function Count({ n, on }: { n: number; on: boolean }) {
  return (
    <span
      className={`ml-auto grid h-5 min-w-5 place-items-center rounded-full px-1.5 text-xs font-bold ${
        on ? "bg-white/20 text-white" : "bg-warn-soft text-warn"
      }`}
    >
      {n}
      <span className="sr-only">{n === 1 ? " thing waits" : " things wait"}</span>
    </span>
  )
}

export function Network({ cluster }: { cluster: AdminOverview["cluster"] }) {
  return (
    <span
      className={`rounded-full px-2 py-0.5 text-xs font-semibold ${
        cluster === "mainnet" ? "bg-bad-soft text-bad" : "bg-gold-soft text-gold-ink"
      }`}
    >
      {cluster}
    </span>
  )
}

/** The shop's state (one dot), the network and the owner's wallet, at the foot of the sidebar. */
function Status({ o }: { o: AdminOverview }) {
  const owner = useOwner(o)
  const shop = shopState(o)
  return (
    <dl className="flex flex-col gap-2.5 rounded-2xl bg-soft p-3.5 text-sm">
      <div className="flex items-center justify-between gap-2">
        <dt className="text-muted">Shop</dt>
        <dd className={`flex items-center gap-1.5 font-semibold ${shop.text}`}>
          <span className={`size-2 rounded-full ${shop.dot}`} aria-hidden="true" />
          {shop.label}
        </dd>
      </div>
      <div className="flex items-center justify-between gap-2">
        <dt className="text-muted">Network</dt>
        <dd>
          <Network cluster={o.cluster} />
        </dd>
      </div>
      <div className="flex items-center justify-between gap-2">
        <dt className="text-muted">Owner wallet</dt>
        <dd className="min-w-0 truncate font-semibold">
          <OwnerState owner={owner} />
        </dd>
      </div>
    </dl>
  )
}

function OwnerState({ owner }: { owner: Owner }) {
  if (owner.wallet) {
    return (
      <span className="text-good" title={owner.wallet.address}>
        {owner.wallet.standardWallet.name}
      </span>
    )
  }
  return (
    <button type="button" className="text-ink underline underline-offset-2" onClick={owner.connect}>
      Connect
    </button>
  )
}

/** On phones: the owner's wallet as one chip, connected or not. */
function OwnerChip({ o }: { o: AdminOverview }) {
  const owner = useOwner(o)
  return owner.wallet
    ? (
      <span
        className="flex h-9 items-center gap-1.5 rounded-full bg-good-soft px-3 text-sm font-semibold text-good"
        title={`Signing as owner in ${owner.wallet.standardWallet.name}`}
      >
        <Wallet size={15} aria-hidden="true" />Owner
      </span>
    )
    : (
      <button
        type="button"
        onClick={owner.connect}
        className="flex h-9 items-center gap-1.5 rounded-full bg-white px-3 text-sm font-semibold shadow-[inset_0_0_0_1.5px_var(--color-line)]"
      >
        <Wallet size={15} aria-hidden="true" />Connect
      </button>
    )
}

export const shopState = (o: Pick<AdminOverview, "salesStopped" | "program">) =>
  o.program.paused
    ? { label: "Program paused", text: "text-bad", dot: "bg-bad" }
    : o.salesStopped
    ? { label: "Sales stopped", text: "text-warn", dot: "bg-warn" }
    : { label: "Open", text: "text-good", dot: "bg-good" }

function Me() {
  const { accountId } = useSession()
  if (!accountId) return null
  return (
    <p className="flex items-center gap-2.5 px-2 text-sm">
      <Avatar id={accountId} size={28} />
      <span className="min-w-0 truncate font-semibold" title={accountId}>{shortAccount(accountId)}</span>
    </p>
  )
}
