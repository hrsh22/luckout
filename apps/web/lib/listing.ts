import { PRODUCT_ID, VoucherSummary } from "@luckout/api"
import { Schema } from "effect"
import { cache } from "react"
import { apiUrl } from "./api.ts"

// Read on the server as a page renders: our catalog copy (GET /listings), which asks Bitrefill nothing. Each answer is
// kept an hour for every visitor (Next.js's data cache), as the copy itself changes only twice a day.

/** A card as our catalog copy lists it, as a plain object a client component can take. */
export type Listing = { readonly [K in keyof VoucherSummary]: VoucherSummary[K] }

const KEEP = { next: { revalidate: 3600 } }

/**
 * A card's listing, for its page's title, search result and first paint. `null`: the copy hasn't got it, so it's a
 * made-up id or a card the copy doesn't list (newer than the copy, or out of stock when it was copied), whose page still
 * loads it in the browser. `undefined`: the server couldn't say. Once per request: the metadata and the page share it.
 */
export const cardListing = cache(async (id: string): Promise<Listing | null | undefined> => {
  try {
    const res = await fetch(`${apiUrl}/listings/${encodeURIComponent(id)}`, {
      ...KEEP,
      signal: AbortSignal.timeout(5_000)
    })
    // The copy's own answer, not a server without this route.
    if (res.status === 404) return (await res.json().catch(() => undefined))?._tag === "NotFound" ? null : undefined
    if (!res.ok) return undefined
    return { ...Schema.decodeUnknownSync(VoucherSummary)(await res.json()) }
  } catch {
    return undefined
  }
})

/** Every card id our catalog copy lists, for the sitemap; none when the server couldn't say. */
export const cardIds = async (): Promise<ReadonlyArray<string>> => {
  try {
    const res = await fetch(`${apiUrl}/listings`, { ...KEEP, signal: AbortSignal.timeout(10_000) })
    if (!res.ok) return []
    return Schema.decodeUnknownSync(Schema.Array(Schema.String))(await res.json()).filter((id) => PRODUCT_ID.test(id))
  } catch {
    return []
  }
}
