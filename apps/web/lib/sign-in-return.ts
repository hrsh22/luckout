/**
 * Google and Telegram sign-ins leave the site and come back to one fixed page, /sign-in: Privy's allowed OAuth
 * redirect URLs must match exactly, with no wildcards, so one URL per site is the whole list (Privy's security
 * checklist). That page sends the customer on to where they started, kept here for the tab.
 */
const KEY = "luckout.signInReturn"

/** The page Privy sends OAuth sign-ins back to, on this site; none off HTTPS (local development keeps Privy's default). */
export const oauthReturnUrl = (location: { protocol: string; origin: string }) =>
  location.protocol === "https:" ? `${location.origin}/sign-in` : undefined

/** Only a path on this site, never /sign-in itself; anything else, or nothing, goes to the shop. */
export const safeReturn = (path: string | null | undefined) =>
  path && path.startsWith("/") && !path.startsWith("//") && !path.startsWith("/\\") &&
    !/^\/sign-in(?:[/?#]|$)/.test(path)
    ? path
    : "/shop"

/** Called as sign-in starts. */
export const rememberReturn = () => {
  try {
    const here = location.pathname + location.search + location.hash
    if (safeReturn(here) === here) sessionStorage.setItem(KEY, here)
  } catch {}
}

/** Where to go once signed in on /sign-in; read once. */
export const takeReturn = () => {
  let path: string | null = null
  try {
    path = sessionStorage.getItem(KEY)
    sessionStorage.removeItem(KEY)
  } catch {}
  return safeReturn(path)
}

const LINKING = "luckout.linking"
/** How long after leaving to add a way (Google, Telegram) its return still counts as that. */
const LINKING_FOR = 10 * 60_000

/** A noted way-being-added, if it's recent enough to be the one coming back now. */
export const recentLinking = (raw: string | null, now: number): string | undefined => {
  try {
    const v = JSON.parse(raw ?? "null") as { kind?: unknown; at?: unknown } | null
    return v && typeof v.kind === "string" && typeof v.at === "number" && now - v.at >= 0 && now - v.at < LINKING_FOR
      ? v.kind
      : undefined
  } catch {
    return undefined
  }
}

/**
 * Called as adding a way leaves the page (`kind` is the linked account's type, like "google_oauth"). Privy finishes
 * the link on /sign-in, where nothing that started it is left to hear: components/sign-in-ways.tsx (LinkLanded)
 * reads this there and tells the server and the customer.
 */
export const rememberLinking = (kind: string) => {
  try {
    sessionStorage.setItem(LINKING, JSON.stringify({ kind, at: Date.now() }))
  } catch {}
}

/** The way being added, if one was noted recently; read once. */
export const takeLinking = () => {
  let raw: string | null = null
  try {
    raw = sessionStorage.getItem(LINKING)
    sessionStorage.removeItem(LINKING)
  } catch {}
  return recentLinking(raw, Date.now())
}
