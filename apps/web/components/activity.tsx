"use client"

import { GiftCard } from "@/components/gift-card"
import { HelpLink } from "@/components/help-link"
import { Button, buttonVariants } from "@/components/ui/button"
import { cardName, changes, dayLabel, debit, news, refundLeft, seenFor } from "@/lib/activity"
import { errorMessage, invalidate, mutate } from "@/lib/api"
import { explorer } from "@/lib/chain"
import { usd } from "@/lib/format"
import { modeName } from "@/lib/modes"
import { useActivity } from "@/lib/queries"
import { useSession } from "@/lib/session"
import { type Activity, drawProofPath, type SeenPart } from "@luckout/api"
import { ArrowDownLeft, ArrowUpRight, ExternalLink, History, Sparkles, X } from "lucide-react"
import Link from "next/link"
import { usePathname, useRouter } from "next/navigation"
import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"

const keyOf = (a: Activity) => `${a.kind}:${"purchase" in a ? a.purchase.id : a.id}`
const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
const when = (iso: string) =>
  new Date(iso).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
const short = (address: string) => `${address.slice(0, 4)}…${address.slice(-4)}`

/** How much happened since the customer last looked in the Wallet, or in Purchases: that tab's dot. */
export function useActivityNews(part: SeenPart) {
  const { token } = useSession()
  const first = useActivity(token).first
  return first ? news(first.items, seenFor(first, part), part).length : 0
}

/**
 * A toast the moment a card arrives or can't be delivered, or cashback lands, wherever the customer is. Not in
 * Purchases or on that card's page, which show it already.
 */
export function ActivityToasts() {
  const { token } = useSession()
  const first = useActivity(token).first
  const router = useRouter()
  const path = usePathname()
  const before = useRef<{ token: string; items: ReadonlyArray<Activity> }>(undefined)
  useEffect(() => {
    if (!first || !token) return
    const prev = before.current?.token === token ? before.current.items : undefined
    before.current = { token, items: first.items }
    if (!prev || path.startsWith("/purchases")) return
    const wallet = { label: "Wallet", onClick: () => router.push("/wallet") }
    for (const c of changes(prev, first.items)) {
      const p = c.purchase
      if (path === `/shop/${encodeURIComponent(p.voucherId)}`) continue
      const name = cardName(p)
      if (c.kind === "delivered") {
        toast.success(`Your ${name} is ready`, {
          id: `delivered ${p.id}`,
          ...(p.checkoutId
            ? { action: { label: "See the code", onClick: () => router.push(`/purchases?order=${p.checkoutId}`) } }
            : {})
        })
      } else if (c.kind === "failed") {
        toast.error(`Your ${name} couldn't be delivered`, { id: `failed ${p.id}`, description: c.text, action: wallet })
      } else {
        toast.success(`${usd(c.amount)} cashback`, {
          id: `cashback ${p.id}`,
          description: `From your ${name}'s Draw, in your balance.`,
          action: wallet
        })
      }
    }
  }, [first, token, path, router])
  return null
}

/**
 * "While you were away": what happened since the customer last looked here (the Wallet, or Purchases), said once.
 * Opening the page marks it seen (its tab's dot goes), but what was new stays here for this visit until they close it.
 */
export function AwayBanner({ part }: { part: SeenPart }) {
  const { token } = useSession()
  const { first, waiting } = useActivity(token)
  const [shown, setShown] = useState<ReturnType<typeof news>>()
  const marked = useRef(false)
  useEffect(() => {
    // From a fresh read, not the one kept from an earlier visit.
    if (!first || waiting || !token || marked.current) return
    marked.current = true
    setShown(news(first.items, seenFor(first, part), part))
    void mutate({ activity: [] }, (c) => c.purchases.activitySeen({ payload: { at: first.asOf, part } }), token).catch(
      () => {}
    )
  }, [first, waiting, token, part])
  if (!shown?.length) return null
  return (
    <section aria-label="While you were away" className="card flex items-start gap-3 border-l-4 border-lilac p-5">
      <div className="min-w-0 flex-1">
        <p className="text-xs font-bold tracking-wide text-muted uppercase">While you were away</p>
        <ul className="mt-1 flex flex-col gap-1">
          {shown.slice(0, 3).map((n) => <li key={n.key}>{n.text}</li>)}
          {shown.length > 3 && <li className="text-muted">And {shown.length - 3} more below.</li>}
        </ul>
      </div>
      <button
        type="button"
        aria-label="Close"
        onClick={() => setShown([])}
        className="-m-1 rounded-full p-1 text-muted hover:text-ink"
      >
        <X size={18} aria-hidden="true" />
      </button>
    </section>
  )
}

/** Every change to the Balance, newest first, by day: a few at first, more on asking. Open one for its whole story. */
export function ActivityList() {
  const { token } = useSession()
  const a = useActivity(token)
  const [count, setCount] = useState(5)
  const [open, setOpen] = useState<string>()
  const heading = <h2 className="font-display text-3xl font-extrabold">Activity</h2>
  if (!a.items?.length) {
    return (
      <section className="flex flex-col gap-3">
        {heading}
        {a.items
          ? (
            <div className="card flex flex-col items-center gap-2 px-6 py-10 text-center">
              <span className="mb-1 grid size-12 place-items-center rounded-2xl bg-soft text-muted">
                <History size={22} aria-hidden="true" />
              </span>
              <p className="font-semibold">Nothing here yet</p>
              <p className="max-w-[40ch] text-sm text-muted">
                Money you add, cards you buy, cashback and withdrawals show up here.
              </p>
            </div>
          )
          : a.error !== undefined
          ? (
            <div className="card flex flex-col items-start gap-3 p-5">
              <p role="alert" className="text-sm font-medium text-bad">
                Couldn't read your activity. {errorMessage(a.error)}
              </p>
              <Button variant="light" size="sm" loading={a.waiting} onClick={() => void invalidate({ activity: [] })}>
                Try again
              </Button>
            </div>
          )
          : <span className="skeleton h-48 rounded-[1.75rem]" />}
      </section>
    )
  }
  const days: Array<[string, Array<Activity>]> = []
  for (const x of a.items.slice(0, count)) {
    const day = dayLabel(x.at)
    if (days.at(-1)?.[0] === day) days.at(-1)![1].push(x)
    else days.push([day, [x]])
  }
  const more = a.items.length > count || a.hasNextPage
  return (
    <section className="flex flex-col gap-3">
      {heading}
      {days.map(([day, items]) => (
        <div key={day} className="flex flex-col gap-2">
          <h3 className="px-1 text-xs font-bold tracking-wide text-muted uppercase">{day}</h3>
          <ul className="card flex flex-col divide-y divide-line px-5 py-1">
            {items.map((x) => {
              const k = keyOf(x)
              return <Row key={k} a={x} open={open === k} onToggle={() => setOpen(open === k ? undefined : k)} />
            })}
          </ul>
        </div>
      ))}
      {more && (
        <button
          type="button"
          disabled={a.loadingMore}
          className="self-start text-sm font-semibold text-muted underline-offset-4 hover:text-ink hover:underline disabled:opacity-50"
          onClick={() => {
            setCount(count + 20)
            if (count + 20 > a.items!.length && a.hasNextPage) a.more()
          }}
        >
          {a.loadingMore ? "Loading…" : "Show more"}
        </button>
      )}
    </section>
  )
}

const tile = "grid size-9 shrink-0 place-items-center rounded-full"
const TxLink = ({ tx, children = "Onchain record" }: { tx: string | undefined; children?: React.ReactNode }) =>
  tx
    ? (
      <a
        href={explorer(tx)}
        target="_blank"
        rel="noreferrer"
        className="inline-flex items-center gap-1 text-muted underline-offset-2 hover:underline"
      >
        {children}
        <ExternalLink size={13} aria-hidden="true" />
      </a>
    )
    : null

/** One line of the timeline an opened row shows. */
const Step = (
  { done = true, children, at, tx }: {
    done?: boolean
    children: React.ReactNode
    at?: string | undefined
    tx?: string | undefined
  }
) => (
  <li className="relative pb-3 pl-6 last:pb-0">
    <span
      className={`absolute top-1 left-0 size-3 rounded-full ${done ? "bg-good" : "border-2 border-warn bg-white"}`}
      aria-hidden="true"
    />
    <span className="block">{children}</span>
    {(at || tx) && (
      <span className="flex flex-wrap gap-x-2 text-xs text-muted">
        {at && when(at)}
        <TxLink tx={tx} />
      </span>
    )}
  </li>
)

function Row({ a, open, onToggle }: { a: Activity; open: boolean; onToggle: () => void }) {
  const r = describe(a)
  return (
    <li>
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flex w-full items-center gap-3 py-3 text-left"
      >
        {r.icon}
        <span className="min-w-0 flex-1">
          <span className="line-clamp-2 font-semibold break-words">{r.title}</span>
          <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm text-muted">{r.sub}</span>
        </span>
        <span className="shrink-0 text-right font-semibold whitespace-nowrap tabular-nums">{r.amount}</span>
      </button>
      {open && <div className="flex flex-col gap-3 pb-4 text-sm sm:pl-12">{r.details}</div>}
    </li>
  )
}

/** A row's look and the story it opens to, in plain words. */
const describe = (a: Activity) => {
  if (a.kind === "deposit") {
    return {
      icon: (
        <span className={`${tile} bg-good-soft text-good`}>
          <ArrowDownLeft size={17} aria-hidden="true" />
        </span>
      ),
      title: "Added",
      sub: <>From your Deposit Address · {clock(a.at)}</>,
      amount: <span className="text-good">+{usd(a.amount)}</span>,
      details: (
        <ul>
          <Step at={a.at} tx={a.id}>Moved into your balance from your Deposit Address</Step>
        </ul>
      )
    }
  }
  if (a.kind === "withdrawal") {
    return {
      icon: (
        <span className={`${tile} bg-soft`}>
          <ArrowUpRight size={17} aria-hidden="true" />
        </span>
      ),
      title: "Withdrawn",
      sub: <>{a.to ? `To ${short(a.to)}` : "Sent out"} · {clock(a.at)}</>,
      amount: <>−{usd(a.amount)}</>,
      details: (
        <ul>
          <Step at={a.at} tx={a.id}>
            {usd(a.amount - a.fee)} sent{a.to && (
              <>
                {" "}
                to <span className="font-mono text-xs break-all">{a.to}</span>
              </>
            )}
          </Step>
          {a.fee > 0 && <Step>{usd(a.fee)} of it opened that address's USDC account</Step>}
        </ul>
      )
    }
  }
  const p = a.purchase
  const name = cardName(p)
  const icon = (
    <GiftCard
      v={{ name: p.voucherName, image: p.image, background: p.background }}
      notch={4}
      className="h-9 w-[56px] shrink-0 rounded-lg text-[7px]"
    />
  )
  if (a.kind === "cashback") {
    const cashback = p.draw?.cashback ?? 0
    const proof = p.draw?.proof
    return {
      icon: (
        <span className={`${tile} bg-gold-soft text-gold-ink`}>
          <Sparkles size={17} aria-hidden="true" />
        </span>
      ),
      title: "Cashback",
      sub: <>{modeName(p.mode)} Draw · {name}</>,
      amount: <span className="text-good">+{usd(cashback)}</span>,
      details: (
        <>
          <ul>
            <Step at={a.at} tx={proof?.tx}>{usd(cashback)} from the Draw on your {name}, into your balance</Step>
          </ul>
          {proof && (
            <Link
              href={drawProofPath(proof.tx, proof.checkout, proof.card)}
              className="font-semibold underline underline-offset-4"
            >
              See how it was drawn
            </Link>
          )}
        </>
      )
    }
  }
  const price = debit(p)
  const left = refundLeft(p)
  const failed = p.status === "failed"
  const onItsWay = p.status === "pending" || p.status === "waiting"
  return {
    icon,
    title: name,
    sub: (
      <>
        {failed ? "Not delivered · refunded" : onItsWay ? "Getting your code" : "Card bought"} · {clock(a.at)}
        {left > 0 && (
          <span className="rounded-full bg-warn-soft px-2 text-xs font-semibold text-warn">{usd(left)} on its way</span>
        )}
      </>
    ),
    amount: failed
      ? (
        <span className="flex flex-col items-end">
          <s className="text-muted">−{usd(price)}</s>
          <span className="text-xs text-good">Refunded</span>
        </span>
      )
      : <span className={onItsWay ? "animate-pulse" : ""}>−{usd(price)}</span>,
    details: (
      <>
        <ul>
          <Step at={p.createdAt} tx={p.admitTx}>Paid {usd(price)} from your balance</Step>
          {onItsWay && <Step done={false}>Getting your code, usually under a minute</Step>}
          {p.status === "delivered" && <Step at={p.updatedAt} tx={p.settleTx}>Delivered</Step>}
          {failed && <Step tx={p.settleTx}>Our supplier couldn't deliver it: nothing for you to do</Step>}
          {failed && !p.refund && <Step>The full {usd(price)} is back in your balance</Step>}
          {failed && p.refund && price > p.refund.amount && (
            <Step>{usd(price - p.refund.amount)} back in your balance</Step>
          )}
          {failed && p.refund && (left > 0
            ? (
              <Step done={false}>
                {usd(left)} on its way from our side, usually within an hour.{" "}
                <HelpLink href="/docs/refunds#part-of-a-refund-on-its-way">Why it takes longer</HelpLink>
              </Step>
            )
            : (
              <Step at={p.refund.paidAt} tx={p.refund.paidTx}>
                The last {usd(p.refund.amount)} back in your balance
              </Step>
            ))}
        </ul>
        <div className="flex flex-wrap gap-2">
          {p.status === "delivered" && p.checkoutId && (
            <Link href={`/purchases?order=${p.checkoutId}`} className={buttonVariants({ size: "sm" })}>
              See the code
            </Link>
          )}
          {failed && (
            <Link href={`/shop/${encodeURIComponent(p.voucherId)}`} className={buttonVariants({ size: "sm" })}>
              Try another {p.voucherName} card
            </Link>
          )}
        </div>
      </>
    )
  }
}
