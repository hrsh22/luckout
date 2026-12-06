"use client"

import { SignInCard } from "@/components/sign-in-card"
import { useSession } from "@/lib/session"
import { takeReturn } from "@/lib/sign-in-return"
import { LoaderCircle } from "lucide-react"
import { useRouter } from "next/navigation"
import { useEffect } from "react"

/** Finishes a sign-in that came back from Google or Telegram, then returns the customer to where they started. */
export function SignInReturn() {
  const { accountId, ready, signing } = useSession()
  const router = useRouter()
  useEffect(() => {
    if (accountId && !signing) router.replace(takeReturn())
  }, [accountId, signing, router])
  if (accountId || signing || !ready) {
    return (
      <p role="status" className="flex items-center gap-2 text-ink-soft">
        <LoaderCircle className="size-5 animate-spin" aria-hidden="true" /> Signing you in
      </p>
    )
  }
  return <SignInCard title="Sign in" body="To shop, check your purchases and use your Balance." />
}
