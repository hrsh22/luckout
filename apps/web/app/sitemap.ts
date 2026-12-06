import { docHref, DOCS } from "@/lib/docs"
import { siteUrl } from "@/lib/site"
import type { MetadataRoute } from "next"

export default function sitemap(): MetadataRoute.Sitemap {
  return ["", "/shop", ...DOCS.map(docHref)].map((path) => ({
    url: `${siteUrl}${path}`,
    changeFrequency: "weekly"
  }))
}
