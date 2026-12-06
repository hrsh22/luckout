"use client"

import { shortAccount } from "@/components/avatar"
import { Button } from "@/components/ui/button"
import { Sheet } from "@/components/ui/sheet"
import { api, errorMessage, invalidate } from "@/lib/api"
import { signedInWith } from "@/lib/onboarding"
import { useSession } from "@/lib/session"
import { canAdd, currentWay, type Kind, type Linked, wayName, wayNote, waysIn } from "@/lib/sign-ins"
import { rememberLinking, rememberReturn, takeLinking } from "@/lib/sign-in-return"
import { useLinkAccount, usePrivy, useUnlinkTelegram } from "@privy-io/react-auth"
import { KeyRound, Mail, Plus, Send, Wallet } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"

/** One of the customer's Privy linked accounts. */
type Account = NonNullable<ReturnType<typeof usePrivy>["user"]>["linkedAccounts"][number]

/** The customer's ways in, and the one this session used. Undefined `ways` until Privy has the user. */
export function useSignInWays() {
  const { user } = usePrivy()
  const accounts = user?.linkedAccounts ?? []
  return {
    accounts,
    ways: user ? waysIn<Account>(accounts) : undefined,
    current: user ? currentWay<Account>(accounts, signedInWith(user.id)) : undefined
  }
}

/** "you@gmail.com", "@handle", or an outside wallet's address shortened. */
export const wayWho = (a: Linked) => {
  const { who } = wayName(a)
  return a.type === "wallet" ? shortAccount(who) : who
}

/**
 * The account as its owner knows it, wherever it's named (nav pill, menu, Welcome): the email, @handle or outside
 * wallet they sign in with, else the account's own address (their Deposit Address).
 */
export const accountName = (current: Linked | undefined, id: string) => (current && wayWho(current)) || shortAccount(id)

/** "Google · you@gmail.com" */
export const wayText = (a: Linked) => [wayName(a).kind, wayWho(a)].filter(Boolean).join(" · ")

function GoogleMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
      <path
        fill="#4285F4"
        d="M23.5 12.3c0-.8-.1-1.6-.2-2.3H12v4.4h6.5a5.6 5.6 0 0 1-2.4 3.6v3h3.9c2.3-2.1 3.5-5.2 3.5-8.7z"
      />
      <path
        fill="#34A853"
        d="M12 24c3.2 0 6-1.1 8-2.9l-3.9-3c-1.1.7-2.5 1.2-4.1 1.2-3.1 0-5.8-2.1-6.7-5H1.3v3.1A12 12 0 0 0 12 24z"
      />
      <path fill="#FBBC05" d="M5.3 14.3a7.2 7.2 0 0 1 0-4.6V6.6h-4a12 12 0 0 0 0 10.8l4-3.1z" />
      <path fill="#EA4335" d="M12 4.8c1.8 0 3.3.6 4.6 1.8l3.4-3.4A12 12 0 0 0 1.3 6.6l4 3.1c.9-2.9 3.6-4.9 6.7-4.9z" />
    </svg>
  )
}

export function WayIcon({ type, size = "size-10" }: { type: string; size?: string }) {
  const tint = type === "telegram"
    ? "bg-sky-soft text-[#2B7CC4]"
    : type === "wallet"
    ? "bg-lilac-soft text-ink"
    : "bg-soft text-ink-soft"
  return (
    <span className={`grid ${size} shrink-0 place-items-center rounded-full ${tint}`} aria-hidden="true">
      {type === "google_oauth"
        ? <GoogleMark className="size-[45%]" />
        : type === "email"
        ? <Mail className="size-[45%]" />
        : type === "telegram"
        ? <Send className="size-[45%]" />
        : type === "wallet"
        ? <Wallet className="size-[45%]" />
        : <KeyRound className="size-[45%]" />}
    </span>
  )
}

const ADD: Record<Kind, string> = { email: "Email", google_oauth: "Google", telegram: "Telegram", wallet: "Wallet" }
/** Privy's names for what was being linked, for an error. */
const LINKING: Record<string, string> = {
  email: "email",
  google: "Google account",
  telegram: "Telegram",
  siws: "wallet"
}

/**
 * Back from Google or Telegram with a way added: Privy finished the link on /sign-in, where nothing that started it is
 * left to hear. Once the way shows up, the server is told (it reads them at sign-in: a Telegram connects the bot) and
 * so is the customer. Mounted once for the app (providers.tsx).
 */
export function LinkLanded() {
  const { accountId, resync } = useSession()
  const { ways } = useSignInWays()
  // Read as the app loads, which a return from Google or Telegram always is.
  const [kind] = useState(takeLinking)
  const done = useRef(false)
  useEffect(() => {
    if (!kind || done.current || !accountId || !ways?.some((a) => a.type === kind)) return
    done.current = true
    toast.success(`${ADD[kind as Kind] ?? "Sign-in"} added`)
    void resync().then(() => invalidate({ telegram: [] })).catch(() => {})
  }, [kind, accountId, ways, resync])
  return null
}

/**
 * Settings → Ways to sign in: every way into this account, the one in use, and adding or removing one (in Privy, which
 * keeps them, ADR-0015). Two ways in means forgetting which one was used, or losing one, doesn't lock anyone out.
 */
export function SignInWays() {
  const { accounts, ways, current } = useSignInWays()
  const { token, resync } = useSession()
  const { unlinkEmail, unlinkGoogle, unlinkWallet } = usePrivy()
  const { unlink: unlinkTelegram } = useUnlinkTelegram()
  const [adding, setAdding] = useState(false)
  const [removing, setRemoving] = useState<Account>()
  const [busy, setBusy] = useState(false)

  // The server reads them at sign-in (a Telegram for the bot, the admin's view): sign in to it again after a change.
  const synced = () => resync().then(() => invalidate({ telegram: [] })).catch(() => {})

  // Privy tells every link handler on the page about every link: answer only for ones started here.
  const mine = useRef(false)
  const { linkEmail, linkGoogle, linkTelegram, linkWallet } = useLinkAccount({
    onSuccess: ({ linkedAccount }) => {
      if (!mine.current) return
      mine.current = false
      takeLinking()
      setAdding(false)
      toast.success(`${wayName(linkedAccount).kind} added`)
      void synced()
    },
    onError: (code, details) => {
      if (!mine.current) return
      mine.current = false
      takeLinking()
      setAdding(false)
      const what = LINKING[details?.linkMethod ?? ""] ?? "account"
      if (code === "linked_to_another_user") toast.error(`That ${what} already opens another Luckout account.`)
      else if (code === "cannot_link_more_of_type") toast.error(`This account has a ${what} already.`)
      else if (code !== "exited_link_flow") toast.error(`Couldn't add it (${code}). Try again.`)
    }
  })

  const add = (k: Kind) => {
    mine.current = true
    setAdding(true)
    // Google and Telegram leave the page and come back to /sign-in, which sends the customer back here (LinkLanded).
    if (k === "google_oauth" || k === "telegram") {
      rememberReturn()
      rememberLinking(k)
    }
    if (k === "email") linkEmail()
    else if (k === "google_oauth") linkGoogle()
    else if (k === "telegram") linkTelegram()
    else linkWallet()
  }

  const remove = async (a: Account) => {
    const w = a as Linked
    setBusy(true)
    try {
      if (w.type === "email") await unlinkEmail(w.address!)
      else if (w.type === "google_oauth") await unlinkGoogle(w.subject!)
      else if (w.type === "wallet") await unlinkWallet(w.address!)
      else if (w.type === "telegram") {
        await unlinkTelegram({ telegramUserId: w.telegramUserId! })
        // The bot stops buying for them at once, as Settings → Telegram's Disconnect does.
        await api((c) => c.telegram.unlink(), token)
      }
      toast.success(`${wayName(w).kind} removed`)
      setRemoving(undefined)
      await synced()
    } catch (e) {
      toast.error(errorMessage(e))
    }
    setBusy(false)
  }

  const others = removing && ways?.filter((a) => a !== removing).map((a) => wayName(a).kind)
  const hasWallet = ways?.some((a) => a.type === "wallet")
  return (
    <section id="sign-in" className="flex scroll-mt-28 flex-col gap-4">
      <div>
        <h2 className="font-display text-3xl font-extrabold">Ways to sign in</h2>
        <p className="mt-1 max-w-[60ch] text-ink-soft">Each one opens this same account.</p>
      </div>
      <div className="card flex flex-col gap-4 p-6">
        {!ways
          ? <span className="skeleton h-12 w-full rounded-2xl" />
          : (
            <ul className="flex flex-col divide-y divide-line">
              {ways.map((a) => (
                <li key={wayNote(a)} className="flex items-center gap-3 py-3 first:pt-0 last:pb-0">
                  <WayIcon type={a.type} />
                  <div className="min-w-0 flex-1">
                    <p className="flex flex-wrap items-center gap-x-2 font-semibold">
                      {wayName(a).kind}
                      {a === current && (
                        <span className="pill bg-good-soft! py-0.5! text-xs! text-good">This sign-in</span>
                      )}
                    </p>
                    <p className="truncate text-sm text-muted" title={wayName(a).who}>{wayWho(a)}</p>
                  </div>
                  {ways.length > 1 && <Button variant="ghost" size="sm" onClick={() => setRemoving(a)}>Remove</Button>}
                </li>
              ))}
            </ul>
          )}
        {ways?.length === 1 && (
          <p role="note" className="rounded-2xl bg-warn-soft p-4 text-[15px] text-warn">
            Only one way in. Add another, so losing it doesn't lock you out.
          </p>
        )}
        {ways && (
          <div className="flex flex-wrap gap-2">
            {canAdd(accounts).map((k) => (
              <Button key={k} variant="light" size="sm" disabled={adding} onClick={() => add(k)}>
                <Plus />
                {k === "wallet" && hasWallet ? "Another wallet" : ADD[k]}
              </Button>
            ))}
          </div>
        )}
      </div>
      <Sheet
        open={!!removing}
        onOpenChange={(o) => !o && !busy && setRemoving(undefined)}
        title={`Remove ${removing ? wayName(removing).kind : ""}?`}
        description={
          <>
            You'll sign in with {others?.join(" or ")} instead.
            {removing?.type === "telegram" && " The bot disconnects too."}
          </>
        }
      >
        <div className="flex flex-col gap-2">
          <Button size="lg" variant="danger" loading={busy} onClick={() => removing && void remove(removing)}>
            Remove
          </Button>
          <Button size="lg" variant="ghost" disabled={busy} onClick={() => setRemoving(undefined)}>Cancel</Button>
        </div>
      </Sheet>
    </section>
  )
}
