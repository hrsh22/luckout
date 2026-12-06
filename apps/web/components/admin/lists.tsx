"use client"

import { ModeChip } from "@/components/purchase-view"
import { AddressLink, AdminTabs, ago, LastFigures, stepLabel, TONE } from "@/components/admin/shared"
import { shortAccount } from "@/components/avatar"
import { SignInCard } from "@/components/sign-in-card"
import { NoPage } from "@/components/site-chrome"
import { Button } from "@/components/ui/button"
import { heldByAll, purchaseIdIn, timeline } from "@/lib/admin-lists"
import { errorMessage, failure } from "@/lib/api"
import { explorer } from "@/lib/chain"
import { dollars, limitsText, usd, usdDown, usdUp } from "@/lib/format"
import { modeName } from "@/lib/modes"
import { dataOf, orIdle, readFamily } from "@/lib/queries"
import { useSession } from "@/lib/session"
import { ADMIN_LIST_LIMIT, type AdminLogin, type AdminPurchase, type AdminUser } from "@luckout/api"
import { useAtomValue } from "@effect/atom-react"
import type { AsyncResult, Atom } from "effect/reactivity"
import { RegistryContext } from "@effect/atom-react"
import { ArrowUpRight } from "lucide-react"
import Link from "next/link"
import { useSearchParams } from "next/navigation"
import { type ReactNode, useContext, useState } from "react"

// The admin's read-only Purchases and Users pages: a glance at who bought what and who holds what.
// Same gate as the Control room: the server answers admins only, everyone else sees "No page here".

/** Read again every 30 seconds. */
const purchases = readFamily(
  (k: { token: string; account?: string | undefined; id?: string | undefined }) => (c) =>
    c.admin.purchases({ query: { ...(k.account ? { account: k.account } : {}), ...(k.id ? { id: k.id } : {}) } }),
  { every: () => 30_000, keys: { admin: [] } }
)
/** Not polled: each load reads every listed customer's account from Solana. */
const users = readFamily((_token: string) => (c) => c.admin.users(), { keys: { admin: [] } })

export function useAdminList<A, E>(atom: (token: string) => Atom.Atom<AsyncResult.AsyncResult<A, E>>) {
  const { accountId, token, ready } = useSession()
  const registry = useContext(RegistryContext)
  const q = useAtomValue(orIdle(token && atom(token)))
  const data = dataOf(q)
  const error = failure(q)
  const gate = ready && !accountId
    ? <SignInCard title="Sign in to continue" body="Sign in with your admin account." />
    : (error as { _tag?: string } | undefined)?._tag === "NotFound"
    ? <NoPage />
    : !data
    ? error
      ? <p role="alert" className="font-medium text-bad">{errorMessage(error)}</p>
      : <div className="skeleton h-96 rounded-[1.75rem]" aria-busy="true" />
    : undefined
  // A failed refresh leaves the last rows on screen, and says so.
  const stale = data && error ? <LastFigures error={error} /> : undefined
  return { data, gate, stale, refresh: () => token && registry.refresh(atom(token)), refreshing: q.waiting }
}

export function Page({ title, body, children }: { title: string; body?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-4">
        <AdminTabs />
        <div>
          <h1 className="font-display text-5xl leading-[0.95] font-extrabold tracking-[-0.03em]">{title}</h1>
          {body && <p className="mt-2 text-ink-soft">{body}</p>}
        </div>
      </header>
      {children}
    </div>
  )
}

export function Filter(
  { value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder: string }
) {
  return (
    <input
      className="field max-w-md"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      aria-label={placeholder}
    />
  )
}

/** label: value pairs in a purchase's or user's expanded details. */
function Facts({ items }: { items: ReadonlyArray<[string, ReactNode] | false | undefined> }) {
  return (
    <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[max-content_1fr]">
      {items.filter((x) => !!x).map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted">{k}</dt>
          <dd className="min-w-0 break-all">{v}</dd>
        </div>
      ))}
    </dl>
  )
}

const Ext = ({ href, children }: { href: string; children: ReactNode }) => (
  <a
    href={href}
    target="_blank"
    rel="noreferrer"
    className="inline-flex items-center gap-1 font-medium underline underline-offset-2"
  >
    {children}
    <ArrowUpRight size={14} aria-hidden="true" />
  </a>
)

const stepTone = (step: string) =>
  step === "settled"
    ? TONE.good
    : step === "stuck"
    ? TONE.bad
    : step === "failed" || step === "rejected"
    ? TONE.muted
    : step === "waiting" || step === "restock"
    ? TONE.warn
    : TONE.busy

export const matches = (q: string, ...fields: ReadonlyArray<string | undefined>) =>
  fields.some((f) => f?.toLowerCase().includes(q.trim().toLowerCase()))

export function AdminPurchases() {
  const params = useSearchParams()
  const account = params.get("account") ?? undefined
  // An alert's button opens this list on its checkout or card ("?q=<id>").
  const [q, setQ] = useState(params.get("q") ?? "")
  // A whole purchase or checkout id is asked of the server, so one older than the loaded list is still found.
  const id = purchaseIdIn(q)
  const { data, gate, stale } = useAdminList((token) => purchases({ token, account, id }))
  const shown =
    data?.filter((p) =>
      matches(q, p.accountId, p.voucherName, stepLabel(p.step), modeName(p.mode), p.id, p.checkoutId, p.invoiceId)
    ) ?? []
  // A full page may not be everything: say "latest", never "everything".
  const full = (data?.length ?? 0) >= ADMIN_LIST_LIMIT
  return (
    <Page
      title="Purchases"
      body={account
        ? (
          <>
            {full ? `Latest ${ADMIN_LIST_LIMIT} of` : "All of"} <b className="text-ink">{account}</b>.{" "}
            <Link href="/admin/purchases" className="underline">Everyone</Link>
          </>
        )
        : `Latest ${ADMIN_LIST_LIMIT}. Paste an id to find an older one.`}
    >
      {gate ?? (
        <>
          {stale}
          <Filter value={q} onChange={setQ} placeholder="Filter by account, card, mode, step or id" />
          <ul className="flex flex-col gap-2">
            {shown.map((p) => <PurchaseRow key={p.id} p={p} />)}
            {shown.length === 0 && <li className="text-muted">No purchases{q ? " match" : " yet"}.</li>}
          </ul>
        </>
      )}
    </Page>
  )
}

function PurchaseRow({ p }: { p: AdminPurchase }) {
  return (
    <li>
      <details className="group rounded-[1.25rem] bg-white shadow-card">
        <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-4 gap-y-1 p-4 [&::-webkit-details-marker]:hidden">
          <span className="min-w-0 flex-1 font-semibold">
            {p.voucherName} {p.value}
            {p.currency ? ` ${p.currency}` : ""}
          </span>
          <span className="truncate text-sm text-muted sm:max-w-56">{p.accountId}</span>
          <ModeChip mode={p.mode} />
          {/* What the customer's own list shows for it, rounded up as charged; the details below are exact. */}
          <span className="w-20 text-right font-medium tabular-nums">
            {usdUp(p.paid ?? p.maxPrice ?? p.referencePrice)}
          </span>
          <span className={`pill ${stepTone(p.step)}`}>{stepLabel(p.step)}</span>
          <span className="w-24 text-right text-sm text-muted">{ago(p.createdAt)}</span>
        </summary>
        <div className="border-t border-soft p-4">
          <Facts
            items={[
              ["Id", p.id],
              [
                "Account",
                <Link
                  key="a"
                  href={`/admin/purchases?account=${encodeURIComponent(p.accountId)}`}
                  className="underline"
                >
                  {p.accountId}
                </Link>
              ],
              ["Mode", modeName(p.mode)],
              ["Reference price", `${dollars(p.referencePrice)} USDC`],
              p.maxPrice !== undefined && ["Max price", `${dollars(p.maxPrice)} USDC`],
              p.paid !== undefined && ["Paid", `${dollars(p.paid)} USDC`],
              p.cashback !== undefined && ["Cashback", `${dollars(p.cashback)} USDC`],
              p.error !== undefined && ["Error", <span key="e" className="text-bad">{p.error}</span>],
              ["Attempts", p.attempts],
              p.invoiceId !== undefined && ["Bitrefill invoice", p.invoiceId],
              p.payAmount !== undefined &&
              ["Paid to Bitrefill", `${dollars(p.payAmount)} USDC (whole checkout ${p.checkoutId.slice(0, 8)}…)`],
              p.payTx !== undefined &&
              ["Payment tx", <Ext key="b" href={explorer(p.payTx)}>{p.payTx.slice(0, 12)}…</Ext>],
              p.admitTx !== undefined &&
              ["Admit tx", <Ext key="x" href={explorer(p.admitTx)}>{p.admitTx.slice(0, 12)}…</Ext>],
              p.settleTx !== undefined &&
              ["Settle tx", <Ext key="s" href={explorer(p.settleTx)}>{p.settleTx.slice(0, 12)}…</Ext>],
              ["Created", new Date(p.createdAt).toLocaleString()],
              timeline(p) !== "" && ["Timing", timeline(p)],
              ["Updated", new Date(p.updatedAt).toLocaleString()]
            ]}
          />
        </div>
      </details>
    </li>
  )
}

export function AdminUsers() {
  // Not polled: each load reads every listed customer's account from Solana.
  const { data, gate, stale, refresh, refreshing } = useAdminList(users)
  const [q, setQ] = useState("")
  const shown = data?.filter((u) => matches(q, u.accountId, u.telegram, u.privyId, ...u.logins.map((l) => l.value))) ??
    []
  const held = heldByAll(data ?? [])
  return (
    <Page
      title="Users"
      body={data && (
        <>
          {data.length >= ADMIN_LIST_LIMIT ? `Latest ${ADMIN_LIST_LIMIT}` : data.length} accounts, holding{" "}
          {held.partial ? "at least " : ""}
          <b className="text-ink">{usd(held.micro)}</b>
          {held.partial ? " (some balances didn't load)" : ""}.
        </>
      )}
    >
      {gate ?? (
        <>
          {stale}
          <div className="flex flex-wrap items-center gap-2">
            <Filter value={q} onChange={setQ} placeholder="Filter by email, username or wallet" />
            <Button variant="soft" loading={refreshing} onClick={refresh}>Refresh</Button>
          </div>
          <ul className="flex flex-col gap-2">
            {shown.map((u) => <UserRow key={u.accountId} u={u} />)}
            {shown.length === 0 && <li className="text-muted">No users{q ? " match" : " yet"}.</li>}
          </ul>
        </>
      )}
    </Page>
  )
}

const KIND: Record<string, string> = {
  email: "Email",
  google: "Google",
  apple: "Apple",
  telegram: "Telegram",
  twitter: "X",
  discord: "Discord",
  github: "GitHub",
  phone: "Phone"
}
/** "Google", "Telegram", or the wallet app ("Phantom") for an outside wallet. */
const kindLabel = (l: AdminLogin) => {
  const k = l.kind === "wallet" ? l.detail ?? "Wallet" : KIND[l.kind] ?? l.kind
  return k.charAt(0).toUpperCase() + k.slice(1)
}
/** A login's value, with an outside wallet shortened. */
const loginValue = (l: AdminLogin) => l.kind === "wallet" ? shortAccount(l.value) : l.value

function UserRow({ u }: { u: AdminUser }) {
  // Who they are at a glance: what they signed up with, else their most recent login, else just the wallet.
  const who = u.createdWith ?? u.logins[0]
  const tgLogin = u.logins.some((l) => l.kind === "telegram")
  return (
    <li>
      <details className="rounded-[1.25rem] bg-white shadow-card">
        <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-4 gap-y-1 p-4 [&::-webkit-details-marker]:hidden">
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate font-semibold">{who ? loginValue(who) : shortAccount(u.accountId)}</span>
            <span className="truncate text-sm text-muted">
              {who ? `${kindLabel(who)} · ${shortAccount(u.accountId)}` : "No sign-in details yet"}
            </span>
          </span>
          <span className="flex flex-wrap gap-1">
            {u.logins.filter((l) => !(who && l.kind === who.kind && l.value === who.value)).map((l) => (
              <span key={`${l.kind}:${l.value}`} className="pill bg-soft! text-ink-soft">{kindLabel(l)}</span>
            ))}
            {u.telegram && !tgLogin && <span className="pill bg-lilac-soft! text-ink">TG {u.telegram}</span>}
          </span>
          <span className="text-sm text-ink-soft">{u.delivered}/{u.purchases} delivered</span>
          {/* As the customer's own balance shows, rounded down; the details below are exact. */}
          <span className="w-24 text-right font-medium tabular-nums">
            {u.balance === undefined ? "—" : usdDown(u.balance)}
          </span>
          <span className="w-24 text-right text-sm text-muted">
            {u.lastPurchaseAt ? ago(u.lastPurchaseAt) : "no buys"}
          </span>
        </summary>
        <div className="border-t border-soft p-4">
          <Facts
            items={[
              u.createdWith && ["Signed up with", `${kindLabel(u.createdWith)} · ${u.createdWith.value}`],
              u.logins.length > 0 && [
                "Linked",
                (
                  <ul key="l" className="flex flex-col gap-0.5">
                    {u.logins.map((l) => (
                      <li key={`${l.kind}:${l.value}`}>
                        <span className="text-muted">{kindLabel(l)}</span>{" "}
                        {l.kind === "wallet" ? <AddressLink address={l.value} full /> : l.value}
                        {l.detail && l.kind !== "wallet" && <span className="text-muted"> ({l.detail})</span>}
                      </li>
                    ))}
                  </ul>
                )
              ],
              u.telegram !== undefined && !tgLogin && ["Telegram", u.telegram],
              u.telegram !== undefined && [
                "Bot chat",
                <Link key="c" href={`/admin/chats?q=${encodeURIComponent(u.accountId)}`} className="underline">
                  Chats with the bot
                </Link>
              ],
              ["Wallet", <AddressLink key="w" address={u.accountId} full />],
              u.privyId !== undefined && ["Privy ID", u.privyId],
              ["Balance", u.balance === undefined ? "didn't load" : `${dollars(u.balance)} USDC`],
              u.perPurchaseLimit !== undefined && u.dailyLimit !== undefined &&
              ["Limits", limitsText(u.perPurchaseLimit, u.dailyLimit)],
              ["Spent", `${dollars(u.spent)} USDC`],
              ["Cashback", `${dollars(u.cashback)} USDC`],
              [
                "Purchases",
                <Link
                  key="p"
                  href={`/admin/purchases?account=${encodeURIComponent(u.accountId)}`}
                  className="underline"
                >
                  {u.purchases} ({u.delivered} delivered)
                </Link>
              ],
              ["Checkout Email", u.checkoutEmail ? "Given" : "None"],
              ["Bitrefill", u.bitrefillConnected ? "Connected" : "Guest"],
              ["First seen", new Date(u.firstSeen).toLocaleString()],
              u.lastSignIn !== undefined && ["Last sign-in", new Date(u.lastSignIn).toLocaleString()]
            ]}
          />
        </div>
      </details>
    </li>
  )
}
