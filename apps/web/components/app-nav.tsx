"use client"

import { ActivityToasts, useActivityNews } from "@/components/activity"
import { Avatar, shortAccount } from "@/components/avatar"
import { Money } from "@/components/money"
import { NavShell } from "@/components/nav-shell"
import { Button } from "@/components/ui/button"
import { cartCount, openCart, useCart } from "@/lib/cart"
import { CartDrawer } from "@/components/cart-drawer"
import { AnimatePresence, motion } from "motion/react"
import { Sheet } from "@/components/ui/sheet"
import { accountName, useSignInWays, WayIcon } from "@/components/sign-in-ways"
import { api, errorMessage } from "@/lib/api"
import { cluster } from "@/lib/chain"
import { useSession } from "@/lib/session"
import { Menu } from "@base-ui/react/menu"
import { ACTIVE_PHASES, arriving, dataOf, useIsAdmin, useTransfers } from "@/lib/queries"
import { usd } from "@/lib/format"
import { wayName } from "@/lib/sign-ins"
import type { Transfer, TransferPhase } from "@luckout/api"
import { useExportWallet } from "@privy-io/react-auth/solana"
import {
  ChevronDown,
  Copy,
  KeyRound,
  LoaderCircle,
  LogOut,
  MonitorSmartphone,
  RotateCw,
  Settings,
  ShieldCheck,
  ShoppingCart,
  Wallet
} from "lucide-react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"

export function AppNav() {
  const { accountId, account, accountError, ready, refresh } = useSession()
  // Each tab its own dot: a card that couldn't be delivered in Purchases, money that came in in the Wallet.
  const purchases = useActivityNews("purchases") > 0
  const wallet = useActivityNews("wallet") > 0
  return (
    <NavShell
      links={[
        { href: "/shop", label: "Shop" },
        { href: "/purchases", label: "Purchases", dot: purchases },
        { href: "/wallet", label: "Wallet", dot: wallet }
      ]}
      right={
        <>
          <ActivityToasts />
          <CartButton />
          {accountId
            ? (
              <>
                {account === undefined && accountError
                  ? (
                    <button
                      type="button"
                      title={`Couldn't read your balance. ${accountError}`}
                      aria-label="Couldn't read your balance. Try again"
                      onClick={() => refresh().catch(() => {})}
                      className="flex h-10 items-center gap-2 rounded-full bg-bad-soft px-4 text-sm font-semibold text-bad"
                    >
                      <RotateCw size={16} aria-hidden="true" />Retry
                    </button>
                  )
                  : (
                    <Link
                      href="/wallet"
                      title="Your Luckout balance"
                      className="relative flex h-10 items-center gap-2 rounded-full bg-gold-soft px-4 text-sm font-semibold text-gold-ink transition-colors hover:bg-gold/40"
                    >
                      <Wallet size={16} aria-hidden="true" />
                      {account === undefined
                        ? <span className="skeleton h-4 w-12 rounded-full" />
                        : <Money micro={account?.balance ?? 0} down />}
                      <Arriving />
                    </Link>
                  )}
                <AccountMenu id={accountId} />
              </>
            )
            : ready
            ? <SignInButton size="sm" />
            : <Pending />}
        </>
      }
    />
  )
}

/**
 * While Privy loads: the balance and account's shapes if this browser was signed in last time (the hint set before
 * the first paint), else the Sign in button, still off. Either way nothing pops in or moves once it's known.
 */
function Pending() {
  return (
    <>
      <span className="hidden items-center gap-2 signed-in:flex" aria-hidden="true">
        <span className="flex h-10 items-center gap-2 rounded-full bg-gold-soft px-4 text-gold-ink">
          <Wallet size={16} />
          <span className="skeleton h-4 w-12 rounded-full" />
        </span>
        <span className="flex h-10 items-center gap-2 rounded-full bg-soft p-1 lg:pr-3">
          <span className="skeleton size-8 rounded-full" />
          <span className="skeleton hidden h-4 w-20 rounded-full lg:block" />
          <ChevronDown size={16} className="hidden text-muted lg:block" />
        </span>
      </span>
      <span className="contents signed-in:hidden">
        <SignInButton size="sm" />
      </span>
    </>
  )
}

/** The Cart, always in the same place: its count, and the drawer it opens. The count pops when it changes. */
function CartButton() {
  const n = cartCount(useCart())
  return (
    <>
      <button
        type="button"
        onClick={openCart}
        aria-label={n === 0 ? "Cart, empty" : `Cart, ${n} ${n === 1 ? "card" : "cards"}`}
        className="relative grid size-10 shrink-0 place-items-center rounded-full bg-soft transition-colors hover:bg-[#ebe9f3]"
      >
        <ShoppingCart size={18} aria-hidden="true" />
        <AnimatePresence initial={false}>
          {n > 0 && (
            <motion.span
              key={n}
              initial={{ scale: 0.4, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              transition={{ type: "spring", stiffness: 520, damping: 22 }}
              className="absolute -top-1 -right-1 grid h-5 min-w-5 place-items-center rounded-full bg-ink px-1 text-xs font-bold text-white"
            >
              {n}
            </motion.span>
          )}
        </AnimatePresence>
      </button>
      <CartDrawer />
    </>
  )
}

/**
 * The one sign-in button: it opens Privy's window (email, Google, Telegram or a Solana wallet, ADR-0015). Where
 * there's no room to show why sign-in stopped (the nav, the receipt), it says so in a toast.
 */
export function SignInButton({ size = "md", label = "Sign in", onDone, inline = false }: {
  size?: "sm" | "md" | "lg"
  label?: string
  onDone?: () => void
  /** The page shows signInError itself. */
  inline?: boolean
}) {
  const { signIn, signing, ready } = useSession()
  const go = () =>
    signIn().then((problem) => {
      if (!problem) return onDone?.()
      if (!inline) problem.cancelled ? toast(problem.message) : toast.error(problem.message)
    })
  return (
    <Button size={size} disabled={!ready || signing} aria-busy={signing || undefined} onClick={() => void go()}>
      {signing && <LoaderCircle className="animate-spin" />}
      {signing ? "Signing in" : label}
    </Button>
  )
}

/** What's about the account itself. Shop, Purchases and Wallet are the nav's, on every screen size. */
function AccountMenu({ id }: { id: string }) {
  const { signOut, token } = useSession()
  const { current } = useSignInWays()
  const { exportWallet } = useExportWallet()
  const isAdmin = useIsAdmin(token)
  const router = useRouter()
  const [everywhere, setEverywhere] = useState(false)
  const item =
    "flex min-h-11 cursor-pointer items-center gap-3 rounded-2xl px-3 text-[15px] font-medium outline-none select-none data-[highlighted]:bg-soft"
  return (
    <>
      <Menu.Root>
        <Menu.Trigger
          className="flex h-10 min-w-0 items-center gap-2 rounded-full bg-soft p-1 font-semibold transition-colors hover:bg-[#ebe9f3] data-[popup-open]:bg-[#ebe9f3] lg:pr-3"
          aria-label={`Account ${accountName(current, id)}`}
          title={current ? wayName(current).who : id}
        >
          <Avatar id={id} size={32} />
          <span className="hidden max-w-[11rem] truncate text-sm lg:block">{accountName(current, id)}</span>
          {/* Below lg it's the avatar alone, a round button like the cart beside it. */}
          <ChevronDown size={16} className="hidden text-muted lg:block" aria-hidden="true" />
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Positioner sideOffset={10} align="end" className="z-40">
            <Menu.Popup className="w-72 origin-[var(--transform-origin)] rounded-[1.75rem] bg-white p-2 shadow-pop outline-none transition-[scale,opacity] duration-150 data-[ending-style]:scale-95 data-[ending-style]:opacity-0 data-[starting-style]:scale-95 data-[starting-style]:opacity-0">
              {/* Who they are as they'd know it, and how they got in, so nobody has to remember (Settings has every way). */}
              <div className="flex items-center gap-3 px-3 pt-2 pb-3">
                <span className="relative shrink-0">
                  <Avatar id={id} size={40} />
                  {current && (
                    <span className="absolute -right-1 -bottom-1 rounded-full bg-white p-0.5">
                      <WayIcon type={current.type} size="size-5" />
                    </span>
                  )}
                </span>
                <div className="min-w-0">
                  <p className="truncate font-semibold" title={current ? wayName(current).who : id}>
                    {accountName(current, id)}
                  </p>
                  <p className="truncate text-sm text-muted">
                    {current ? `Signed in with ${wayName(current).kind}` : `Solana ${cluster}`}
                    {current && cluster !== "mainnet" && ` · ${cluster}`}
                  </p>
                </div>
              </div>
              <Menu.Item
                className={item}
                onClick={() => navigator.clipboard.writeText(id).then(() => toast.success("Account address copied"))}
              >
                {/* The account's own address, not the wallet they may sign in with. */}
                <Copy size={18} className="shrink-0 text-muted" />
                <span className="flex flex-col py-1.5 leading-tight">
                  Copy account address
                  <span className="text-sm font-normal text-muted tabular-nums">{shortAccount(id)}</span>
                </span>
              </Menu.Item>
              <Menu.Item className={item} onClick={() => router.push("/settings")}>
                <Settings size={18} className="text-muted" />Settings
              </Menu.Item>
              {/* The wallet is theirs (ADR-0015): Privy shows the key in its own window, which this page can't read. */}
              <Menu.Item
                className={item}
                onClick={() => void exportWallet({ address: id }).catch((e: unknown) => toast.error(errorMessage(e)))}
              >
                <KeyRound size={18} className="text-muted" />Export your key
              </Menu.Item>
              {isAdmin && (
                <Menu.Item className={item} onClick={() => router.push("/admin")}>
                  <ShieldCheck size={18} className="text-muted" />Admin
                </Menu.Item>
              )}
              <Menu.Separator className="mx-3 my-1 h-px bg-line" />
              <Menu.Item className={`${item} text-bad`} onClick={() => signOut().then(() => router.push("/shop"))}>
                <LogOut size={18} />Sign out
              </Menu.Item>
              <Menu.Item className={`${item} text-bad`} onClick={() => setEverywhere(true)}>
                <MonitorSmartphone size={18} />Sign out everywhere
              </Menu.Item>
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>
      <SignOutEverywhere open={everywhere} onOpenChange={setEverywhere} />
    </>
  )
}

/** Ends every session of this account, on every device (a lost phone, a shared computer), then signs out here too. */
function SignOutEverywhere({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const { signOut, token } = useSession()
  const router = useRouter()
  const [busy, setBusy] = useState(false)
  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      title="Sign out everywhere?"
      description="Including this one. Your balance and purchases stay."
    >
      <div className="flex flex-col gap-2">
        <Button
          size="lg"
          variant="danger"
          loading={busy}
          onClick={async () => {
            setBusy(true)
            try {
              await api((c) => c.session.signOutEverywhere(), token)
              toast.success("Signed out everywhere")
              onOpenChange(false)
              await signOut()
              router.push("/shop")
            } catch (e) {
              toast.error(errorMessage(e))
            }
            setBusy(false)
          }}
        >
          Sign out everywhere
        </Button>
        <Button size="lg" variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
      </div>
    </Sheet>
  )
}

/** Where a Top-Up went, said wherever the customer is. Keyed by the Top-Up, so the top-up form's own toast isn't doubled. */
const landed = (t: Transfer, toWallet: () => void) => {
  const amount = usd(t.usdc)
  const look = { id: t.depositAddress, action: { label: "Wallet", onClick: toWallet } }
  // Delivered to their Deposit Address, from where the server moves it into the Balance within a couple of minutes.
  if (t.phase === "done") {
    toast.success(`Your ${amount} top-up arrived`, {
      id: t.depositAddress,
      description: "In your balance in a minute or two."
    })
  } else if (t.phase === "refunded") {
    toast.error(`Your ${amount} top-up didn't go through`, { ...look, description: "Refunded to your refund address." })
  }
}

/** "+$2.50" while a top-up is on its way into the balance, so it never looks like it vanished. */
function Arriving() {
  const { token, refresh } = useSession()
  const router = useRouter()
  const transfers = dataOf(useTransfers(token))
  const coming = arriving(transfers ?? [])
  // When a transfer lands or is sent back, the balances it changed are read again (this is on every page), and a
  // Top-Up says where it went: the customer needn't have waited on the top-up form for it.
  const phases = useRef<Map<string, TransferPhase>>(undefined)
  useEffect(() => {
    const list = transfers
    if (!list) return
    const before = phases.current
    phases.current = new Map(list.map((t) => [t.depositAddress, t.phase]))
    // Only what changed while we watched: nothing is announced on page load.
    const ended = before
      ? list.filter((t) => ACTIVE_PHASES.has(before.get(t.depositAddress)!) && !ACTIVE_PHASES.has(t.phase))
      : []
    if (ended.length === 0) return
    void refresh().catch(() => {})
    for (const t of ended) landed(t, () => router.push("/wallet"))
  }, [transfers, refresh, router])
  if (coming.length === 0) return null
  const total = coming.reduce((sum, t) => sum + t.usdc, 0)
  return (
    <span
      className="font-medium opacity-70"
      title={`${coming.length === 1 ? "A top-up is" : `${coming.length} top-ups are`} on its way into your balance`}
    >
      +<Money micro={total} />
    </span>
  )
}
