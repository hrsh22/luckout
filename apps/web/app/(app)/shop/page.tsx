import { Catalog } from "@/components/catalog"
import type { Metadata } from "next"
import { Suspense } from "react"

// Its own title and canonical, so search engines don't take it for a copy of the landing page; a search, country or
// category in the URL is the same page.
export const metadata: Metadata = {
  title: "Shop gift cards with USDC",
  description:
    "Thousands of brands for your country, paid in USDC on Solana. Pay the price, or add a little for a shot at cashback.",
  alternates: { canonical: "/shop" }
}

export default function ShopPage() {
  return (
    <Suspense>
      <Catalog />
    </Suspense>
  )
}
