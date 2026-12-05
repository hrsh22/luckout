import type { Metadata, Viewport } from "next"
import localFont from "next/font/local"
import { headers } from "next/headers"
import { preconnect } from "react-dom"
import { VercelInsights } from "@/components/vercel-insights"
import { signedInHint } from "@/lib/session-hint"
import { siteUrl } from "@/lib/site"
import "./globals.css"

const general = localFont({
  variable: "--font-general",
  display: "swap",
  src: [
    { path: "./fonts/GeneralSans-Regular.woff2", weight: "400" },
    { path: "./fonts/GeneralSans-Medium.woff2", weight: "500" },
    { path: "./fonts/GeneralSans-Semibold.woff2", weight: "600" }
  ]
})
const cabinet = localFont({
  variable: "--font-cabinet",
  display: "swap",
  src: [
    { path: "./fonts/CabinetGrotesk-Medium.woff2", weight: "500" },
    { path: "./fonts/CabinetGrotesk-Bold.woff2", weight: "700" },
    { path: "./fonts/CabinetGrotesk-Extrabold.woff2", weight: "800" }
  ]
})

export const metadata: Metadata = {
  // Shared Draw Proof links and Win Cards should point at our domain, not *.vercel.app.
  metadataBase: new URL(siteUrl),
  title: { default: "Luckout: checkout, but lucky", template: "%s | Luckout" },
  description: "Gift cards paid in USDC on Solana, with a provable shot at cashback. You always get the card.",
  openGraph: { siteName: "Luckout", type: "website" }
}

export const viewport: Viewport = { themeColor: "#F2F1F8" }

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // This page view's nonce (proxy.ts): without it the hint below wouldn't run. Reading it renders every page per request.
  const nonce = (await headers()).get("x-nonce") ?? undefined
  // Every page asks the server for something once its script runs: the connection is ready by then. No
  // crossOrigin, as the calls carry the session cookie.
  if (process.env.NEXT_PUBLIC_API_URL) preconnect(process.env.NEXT_PUBLIC_API_URL)
  return (
    // suppressHydrationWarning: the hint below may add data-signed-in before React reads <html>.
    <html
      lang="en"
      data-scroll-behavior="smooth"
      className={`${general.variable} ${cabinet.variable}`}
      suppressHydrationWarning
    >
      <head>
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: signedInHint }} />
      </head>
      <body className="min-h-dvh overflow-x-clip">
        {children}
        <VercelInsights />
      </body>
    </html>
  )
}
