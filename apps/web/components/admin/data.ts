"use client"

import { failure } from "@/lib/api"
import { dataOf, orIdle, readFamily } from "@/lib/queries"
import { useSession } from "@/lib/session"
import { useAtomValue } from "@effect/atom-react"

/** The admin overview, read every 15 seconds. The sidebar and the Overview, Money and Settings pages share this one read. */
const overview = readFamily((_token: string) => (c) => c.admin.overview(), { every: () => 15_000, keys: { admin: [] } })

/** The last overview that loaded, and the last read's error: a failed poll keeps the figures on screen. */
export function useOverview() {
  const { token } = useSession()
  const q = useAtomValue(orIdle(token && overview(token)))
  return { o: dataOf(q), error: failure(q) }
}
