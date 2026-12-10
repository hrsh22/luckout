import type { Metadata } from "next"

// One customer's own page: nothing in it for a search result.
export const metadata: Metadata = { title: "Purchases", robots: { index: false } }

export default function Layout({ children }: { children: React.ReactNode }) {
  return children
}
