import { cardDescription, cardTitle } from "@/lib/card-text"
import { cardListing } from "@/lib/listing"
import { VoucherPage } from "@/components/voucher-page"
import { PRODUCT_ID } from "@luckout/api"
import type { Metadata } from "next"
import { notFound } from "next/navigation"
import { Suspense } from "react"

type Props = { params: Promise<{ id: string }> }

/** An id no card can have is a 404 at once; any other is looked up in our catalog copy (lib/listing.ts). */
const listed = async (params: Props["params"]) => {
  const { id } = await params
  if (!PRODUCT_ID.test(id)) notFound()
  return { id, listing: await cardListing(id) }
}

// A card the copy lists is named in its title and search result, and its page opens with its name and logo. One it
// doesn't list may be made up, so it isn't indexed; its page still loads it from Bitrefill in the browser. The amount and
// mode in the URL are the same page.
export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { id, listing } = await listed(params)
  const canonical = `/shop/${id}`
  if (!listing) {
    return { title: "Gift card", alternates: { canonical }, ...(listing === null ? { robots: { index: false } } : {}) }
  }
  const title = cardTitle(listing.name)
  const description = cardDescription(listing)
  return {
    title,
    description,
    alternates: { canonical },
    // Replaces the root layout's openGraph rather than merging with it, so siteName is repeated.
    openGraph: { title, description, url: canonical, siteName: "Luckout", type: "website" }
  }
}

export default async function Page({ params }: Props) {
  const { listing } = await listed(params)
  return (
    <Suspense>
      <VoucherPage listing={listing ?? undefined} />
    </Suspense>
  )
}
