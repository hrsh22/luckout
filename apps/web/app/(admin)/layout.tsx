import { AdminShell } from "@/components/admin/shell"
import type { Metadata } from "next"
import { headers } from "next/headers"
import { AppProviders } from "../(app)/providers"

export const metadata: Metadata = {
  title: { default: "Admin", template: "%s · Luckout admin" },
  robots: { index: false, follow: false }
}

// The admin panel has its own frame (components/admin/shell.tsx), not the shop's nav and footer, but the same Privy
// and API client as the app.
export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  // This page view's nonce (proxy.ts), for the scripts Privy loads itself.
  const nonce = (await headers()).get("x-nonce") ?? undefined
  return (
    <AppProviders nonce={nonce}>
      <AdminShell>{children}</AdminShell>
    </AppProviders>
  )
}
