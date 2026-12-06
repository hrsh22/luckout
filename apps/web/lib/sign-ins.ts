// The customer's ways to sign in, read from their Privy user. Pure, so node --test checks it; components/sign-in-ways.tsx
// shows it.

/** As much of a Privy linked account as this reads. */
export interface Linked {
  readonly type: string
  readonly address?: string | undefined
  readonly chainType?: string | undefined
  readonly walletClientType?: string | undefined
  readonly enrolledInMfa?: boolean | undefined
  readonly email?: string | null | undefined
  readonly subject?: string | undefined
  readonly telegramUserId?: string | undefined
  readonly username?: string | null | undefined
  readonly firstName?: string | null | undefined
  readonly lastName?: string | null | undefined
  readonly latestVerifiedAt?: Date | string | null | undefined
}

/**
 * Whether `a` signs in through our sign-in window, which offers email, Google, Telegram and a Solana wallet
 * (providers.tsx). Their Privy wallet, a passkey for the two-step check and anything else Privy keeps don't.
 */
export const isWayIn = (a: Linked) =>
  a.type === "email" || a.type === "google_oauth" || a.type === "telegram" ||
  (a.type === "wallet" && a.chainType === "solana" && a.walletClientType !== "privy")

/** Every way into this account, each one opening the same account. */
export const waysIn = <A extends Linked>(accounts: ReadonlyArray<A>) => accounts.filter(isWayIn)

/**
 * Whether the customer could still sign in without `type` (like "telegram"). Privy won't unlink their last way in,
 * and a way our sign-in window doesn't offer wouldn't get them back in.
 */
export const signsInWithout = (accounts: ReadonlyArray<Linked>, type: string) =>
  waysIn(accounts).some((a) => a.type !== type)

/**
 * What this browser keeps of a sign-in: the kind, and for a wallet its address (one customer may link several). Never
 * an email or a name. Privy holds one email, one Google and one Telegram per customer.
 */
export const wayNote = (a: Linked) => a.type === "wallet" ? `wallet:${a.address}` : a.type

const time = (a: Linked) => a.latestVerifiedAt ? new Date(a.latestVerifiedAt).getTime() : 0

/**
 * The way this session signed in: the one noted at sign-in (`note`, from wayNote), else the one used last, as Privy's
 * own window picks it. Linking a way also marks it used, which is why the note comes first.
 */
export const currentWay = <A extends Linked>(accounts: ReadonlyArray<A>, note?: string | undefined) => {
  const ways = waysIn(accounts)
  return ways.find((a) => wayNote(a) === note) ??
    ways.reduce<A | undefined>((last, a) => !last || time(a) > time(last) ? a : last, undefined)
}

const WALLETS: Record<string, string> = { phantom: "Phantom", solflare: "Solflare", backpack: "Backpack" }

/** The way's kind ("Google", "Phantom") and whose it is ("you@gmail.com", "@handle", the wallet's address). */
export const wayName = (a: Linked): { kind: string; who: string } => {
  switch (a.type) {
    case "email":
      return { kind: "Email", who: a.address ?? "" }
    case "google_oauth":
      return { kind: "Google", who: a.email ?? "" }
    case "telegram":
      return {
        kind: "Telegram",
        who: a.username ? `@${a.username}` : [a.firstName, a.lastName].filter(Boolean).join(" ")
      }
    case "wallet": {
      // Privy's id for the wallet app: "phantom", or a detected wallet's own name ("Jupiter Wallet"), shown without
      // "Wallet" so it fits the account menu.
      const app = (a.walletClientType ?? "").replace(/[_-]+/g, " ").trim().replace(/(.)\s+wallet$/i, "$1")
      return {
        kind: WALLETS[app] ?? (app && !/unknown/i.test(app) ? app.charAt(0).toUpperCase() + app.slice(1) : "Wallet"),
        who: a.address ?? ""
      }
    }
    default:
      return { kind: a.type, who: "" }
  }
}

/** The ways our sign-in window offers that this customer could still add: one of each, or another wallet. */
export const KINDS = ["email", "google_oauth", "telegram", "wallet"] as const
export type Kind = (typeof KINDS)[number]
export const canAdd = (accounts: ReadonlyArray<Linked>): Kind[] =>
  KINDS.filter((k) => k === "wallet" || !waysIn(accounts).some((a) => a.type === k))
