"use client"

import { useSignInWays } from "@/components/sign-in-ways"
import { Button } from "@/components/ui/button"
import { useSession } from "@/lib/session"
import { useMfaEnrollment, usePrivy } from "@privy-io/react-auth"
import { KeyRound, ShieldCheck, X } from "lucide-react"
import Link from "next/link"
import { useEffect, useState } from "react"

const NAMES: Record<string, string> = { passkey: "a passkey", totp: "an authenticator app", sms: "text messages" }

/**
 * The two-step check: a passkey or an authenticator code before the customer's wallet signs anything (Privy's wallet
 * MFA), so someone who signs in as them (by email, Google, Telegram or their wallet) still can't spend their Balance.
 * Privy resets it only on Enterprise plans, so losing every method locks the wallet for good: two are asked for.
 */
export function TwoStep() {
  const { user } = usePrivy()
  const { showMfaEnrollmentModal } = useMfaEnrollment()
  const methods = user?.mfaMethods ?? []
  return (
    <section id="security" className="flex scroll-mt-28 flex-col gap-4">
      <div>
        <h2 className="font-display text-3xl font-extrabold">Two-step check</h2>
        <p className="mt-1 max-w-[60ch] text-ink-soft">
          A passkey or authenticator code before your wallet signs, so someone who signs in as you still can't spend
          your Balance.
        </p>
      </div>
      <div className="card flex flex-col items-start gap-4 p-6">
        <p className="flex items-center gap-2 font-semibold">
          {methods.length
            ? (
              <>
                <ShieldCheck className="size-5 text-good" aria-hidden="true" />
                On, with {methods.map((m) => NAMES[m] ?? m).join(" and ")}
              </>
            )
            : "Off"}
        </p>
        {methods.length < 2 && (
          <p role="note" className="rounded-2xl bg-warn-soft p-4 text-[15px] text-warn">
            Add both. Lose every one and nobody can let you back in, not even us.
          </p>
        )}
        <Button size="md" onClick={() => void showMfaEnrollmentModal().catch(() => {})}>
          {methods.length ? "Manage" : "Turn on"}
        </Button>
      </div>
    </section>
  )
}

/** A Balance over this (micro-USDC) is worth the two-step check. */
const TWO_STEP_AT = 50_000_000

/**
 * One note on the Wallet at a time, each hidden for good on this device: a second way to sign in once there's money in
 * the Balance, then the two-step check once it's worth protecting.
 */
export function SafetyNudge({ balance }: { balance: number }) {
  const { user } = usePrivy()
  const { ways } = useSignInWays()
  const { accountId } = useSession()
  const keys = { ways: `luckout.waysNudge.${accountId}`, twoStep: `luckout.twoStepNudge.${accountId}` }
  const [hidden, setHidden] = useState({ ways: true, twoStep: true })
  useEffect(() => {
    const seen = (k: string) => {
      try {
        return localStorage.getItem(k) === "1"
      } catch {
        return false
      }
    }
    setHidden({ ways: seen(keys.ways), twoStep: seen(keys.twoStep) })
  }, [keys.ways, keys.twoStep])
  const note = !user || !ways
    ? undefined
    : ways.length < 2 && balance > 0 && !hidden.ways
    ? "ways"
    : !user.mfaMethods.length && balance >= TWO_STEP_AT && !hidden.twoStep
    ? "twoStep"
    : undefined
  if (!note) return null
  return (
    <p role="note" className="card flex items-center gap-3 p-4 text-[15px]">
      {note === "ways"
        ? <KeyRound className="size-5 shrink-0 text-good" aria-hidden="true" />
        : <ShieldCheck className="size-5 shrink-0 text-good" aria-hidden="true" />}
      <span className="flex-1">
        {note === "ways"
          ? (
            <>
              Keep your Balance in reach:{" "}
              <Link href="/settings#sign-in" className="font-semibold underline">add a second way to sign in</Link>.
            </>
          )
          : (
            <>
              Protect your Balance:{" "}
              <Link href="/settings#security" className="font-semibold underline">turn on the two-step check</Link>.
            </>
          )}
      </span>
      <button
        type="button"
        aria-label="Hide"
        className="grid size-9 place-items-center rounded-full text-muted hover:bg-soft"
        onClick={() => {
          setHidden((h) => ({ ...h, [note]: true }))
          try {
            localStorage.setItem(keys[note], "1")
          } catch {}
        }}
      >
        <X className="size-4" />
      </button>
    </p>
  )
}
