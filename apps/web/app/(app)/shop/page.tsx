import { Catalog } from "@/components/catalog"
import type { Metadata } from "next"
import { Suspense } from "react"

// Its own entry in search results; a country or search in the URL is still the one shop.
export const metadata: Metadata = {
  title: "Shop gift cards",
  description: "Gift cards from thousands of brands, paid in USDC. Pick your country, a card and an amount.",
  alternates: { canonical: "/shop" }
}

export default function ShopPage() {
  return (
    <Suspense>
      <Catalog />
    </Suspense>
  )
}
