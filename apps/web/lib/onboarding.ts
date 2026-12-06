import type { Mode } from "@luckout/api"

// Per-account browser notes: whether welcome was finished or skipped, a mode chosen before the one-time approval
// (the program can only save it once the account exists), the refund address last given for each chain, the way they last paid in Add funds,
// and how they last signed in.

const key = (kind: string, accountId: string) => `luckout.${kind}.${accountId}`

const read = (k: string) => {
  try {
    return localStorage.getItem(k)
  } catch {
    return null
  }
}
const write = (k: string, v: string | null) => {
  try {
    if (v === null) localStorage.removeItem(k)
    else localStorage.setItem(k, v)
  } catch {}
}

export const welcomed = (accountId: string) => read(key("welcomed", accountId)) === "1"
export const markWelcomed = (accountId: string) => write(key("welcomed", accountId), "1")

export const pendingMode = (accountId: string): Mode | undefined => {
  try {
    return JSON.parse(read(key("mode", accountId)) ?? "null") ?? undefined
  } catch {
    return undefined
  }
}
export const setPendingMode = (accountId: string, mode: Mode | undefined) =>
  write(key("mode", accountId), mode === undefined ? null : JSON.stringify(mode))

/** The refund address this customer last gave for 1Click Top-Ups from `chain`, so they needn't type it again. */
export const refundAddress = (accountId: string, chain: string) => read(key(`refund.${chain}`, accountId)) ?? ""
export const setRefundAddress = (accountId: string, chain: string, address: string) =>
  write(key(`refund.${chain}`, accountId), address)

/** The way to pay this customer last chose in Add funds (a Way's id), so it's picked for them next time. */
export const payWith = (accountId: string) => read(key("payWith", accountId)) ?? undefined
export const setPayWith = (accountId: string, id: string) => write(key("payWith", accountId), id)

/**
 * How this Privy user (their DID) last signed in on this browser: a wayNote from lib/sign-ins.ts, never an email. It
 * stays after signing out, so the next sign-in here overwrites it.
 */
export const signedInWith = (privyId: string) => read(key("signedInWith", privyId)) ?? undefined
export const setSignedInWith = (privyId: string, note: string) => write(key("signedInWith", privyId), note)
