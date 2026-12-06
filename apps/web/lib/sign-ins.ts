/** As much of a Privy linked account as this reads. */
export interface Linked {
  readonly type: string
  readonly walletClientType?: string | undefined
  readonly enrolledInMfa?: boolean | undefined
}

/**
 * Whether the customer could still sign in without `type` (a linked account's type, like "telegram"). Privy won't
 * unlink their last way in. Their Privy wallet and a passkey kept for the two-step check don't sign them in.
 */
export const signsInWithout = (accounts: ReadonlyArray<Linked>, type: string) =>
  accounts.some((a) =>
    a.type !== type &&
    a.type !== "smart_wallet" &&
    !(a.type === "wallet" && a.walletClientType === "privy") &&
    !(a.type === "passkey" && a.enrolledInMfa)
  )
