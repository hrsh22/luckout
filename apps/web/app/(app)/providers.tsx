"use client"

import { SessionProvider, useSession } from "@/lib/session"
import { Mark } from "@/components/brand"
import { Welcome } from "@/components/welcome"
import { LinkLanded } from "@/components/sign-in-ways"
import { markWelcomed, welcomed } from "@/lib/onboarding"
import { oauthReturnUrl } from "@/lib/sign-in-return"
import { Dialog } from "@base-ui/react/dialog"
import { PrivyProvider } from "@privy-io/react-auth"
import { toSolanaWalletConnectors } from "@privy-io/react-auth/solana"
import { MotionConfig } from "motion/react"
import { useEffect, useMemo, useRef, useState } from "react"
import { Toaster } from "sonner"

/** Our Privy app. Not a secret; unset, it's the staging app, for local development (production builds must set it). */
const PRIVY_APP_ID = process.env.NEXT_PUBLIC_PRIVY_APP_ID || "cmwz7cuc801kz0gjsauacf152"

/**
 * Privy is the only login (ADR-0015), in Privy's own window: only that window makes the Privy Solana wallet everyone
 * gets, Phantom users too, and their account belongs to it.
 */
const PRIVY_CONFIG = {
  loginMethods: ["email", "google", "telegram", "wallet"],
  appearance: {
    theme: "light",
    // Our buttons are ink; the logo is the app icon.
    accentColor: "#16122b",
    logo: "/logo.png",
    landingHeader: "Sign in to Luckout",
    walletChainType: "solana-only",
    walletList: ["phantom", "solflare", "backpack", "detected_solana_wallets"]
  },
  embeddedWallets: { ethereum: { createOnLogin: "off" }, solana: { createOnLogin: "all-users" } },
  externalWallets: { solana: { connectors: toSolanaWalletConnectors() } }
} satisfies React.ComponentProps<typeof PrivyProvider>["config"]

export function AppProviders({ children, nonce }: { children: React.ReactNode; nonce: string | undefined }) {
  // Under the strict policy (lib/csp.ts), Privy hands the page's nonce to the loaders 'strict-dynamic' doesn't cover:
  // Cloudflare Turnstile's, the invisible CAPTCHA in its window.
  // Google and Telegram come back to /sign-in, the one URL Privy lets them return to (lib/sign-in-return.ts).
  const config = useMemo(() => {
    const back = typeof window === "undefined" ? undefined : oauthReturnUrl(window.location)
    return {
      ...PRIVY_CONFIG,
      ...(nonce ? { scriptNonce: nonce } : {}),
      ...(back ? { customOAuthRedirectUrl: back } : {})
    }
  }, [nonce])
  return (
    <PrivyProvider appId={PRIVY_APP_ID} config={config}>
      <MotionConfig reducedMotion="user">
        <SessionProvider>
          {children}
          <WelcomeGate />
          <LinkLanded />
        </SessionProvider>
      </MotionConfig>
      <Toaster
        // Top: sheets rise from the bottom on phones and keep their main button there, so a toast below would cover it.
        position="top-center"
        toastOptions={{
          className: "!rounded-2xl !font-sans !text-[15px] !shadow-[0_24px_50px_-30px_rgb(22_18_43/0.6)]"
        }}
      />
    </PrivyProvider>
  )
}

/**
 * A new account (signed in, no approval yet) gets Welcome once, over the page it signed in on.
 * No redirect: closing it leaves the customer exactly where they were.
 */
function WelcomeGate() {
  const { accountId, account } = useSession()
  const [open, setOpen] = useState(false)
  // Focus lands on the content, so opening doesn't highlight "Skip for now". Without preventScroll the browser scrolls
  // that content into view under the sticky header, cutting off the step's title on a phone.
  const content = useRef<HTMLDivElement>(null)
  const focusContent = () => (content.current?.focus({ preventScroll: true }), false)
  useEffect(() => {
    if (accountId && account === null && !welcomed(accountId)) setOpen(true)
    if (!accountId) setOpen(false)
  }, [accountId, account])
  const close = () => {
    if (accountId) markWelcomed(accountId)
    setOpen(false)
  }

  return (
    <Dialog.Root open={open} onOpenChange={(o) => !o && close()}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-40 bg-ink/30 backdrop-blur-[6px] transition-opacity duration-300 data-[ending-style]:opacity-0 data-[starting-style]:opacity-0" />
        <Dialog.Popup
          initialFocus={focusContent}
          className="scroll-soft fixed inset-0 z-50 overflow-y-auto bg-canvas outline-none transition-[opacity,translate] duration-300 ease-[cubic-bezier(.2,.9,.25,1)] data-[ending-style]:translate-y-6 data-[ending-style]:opacity-0 data-[starting-style]:translate-y-6 data-[starting-style]:opacity-0 sm:inset-4 sm:rounded-[2.25rem] sm:shadow-pop"
        >
          <Dialog.Title className="sr-only">Welcome to Luckout</Dialog.Title>
          <div className="sticky top-0 z-10 flex items-center justify-between bg-canvas/85 px-6 py-3 backdrop-blur sm:px-10">
            <Mark className="size-8" />
            <Dialog.Close className="h-10 rounded-full px-4 text-sm font-semibold text-muted transition-colors hover:bg-white hover:text-ink">
              Skip for now
            </Dialog.Close>
          </div>
          <div ref={content} tabIndex={-1} className="px-6 pt-1 pb-8 outline-none sm:px-10">
            <Welcome onDone={close} />
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
