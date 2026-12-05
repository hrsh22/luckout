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
