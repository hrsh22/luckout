import { docHref, DOCS } from "@/lib/docs"
import { cardIds } from "@/lib/listing"
import { siteUrl } from "@/lib/site"
import type { MetadataRoute } from "next"

// Made again at most once an hour, from the card list it was made with until then: our catalog copy changes twice a day.
export const revalidate = 3600

/** Our pages, then every card our catalog copy lists (lib/listing.ts): when the server can't say, just our pages. */
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const pages = ["", "/shop", ...DOCS.map(docHref)].map((path) => ({
    url: `${siteUrl}${path}`,
    changeFrequency: "weekly" as const
  }))
  const cards = (await cardIds()).map((id) => ({ url: `${siteUrl}/shop/${id}`, changeFrequency: "daily" as const }))
  return [...pages, ...cards]
}
