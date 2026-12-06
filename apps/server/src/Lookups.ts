import { AdminLookups, LookupSettings } from "@luckout/api"
import { Context, Effect, Layer } from "effect"
import { Alerts } from "./Alerts.ts"
import { PriceClient } from "./GuestClient.ts"
import { loginPool, savedSettings } from "./LoginPool.ts"

// Who Bitrefill's price lookups are made for (ADR-0012). Each visitor gets a guest login of their own (LoginPool.ts), made
// by our price client (GuestClient.ts) the first time they need a price no one has looked up lately: one visitor's
// lookups never use up anyone else's. The browser never sees the login, only the cookie that names it (Edge.ts). Prices
// themselves aren't personal and stay cached for everyone (Bitrefill.ts), so a login is only used for a card no one
// priced lately. Whoever gets no login of their own is served by the shared allowance on our API key, as before.

export { FAILURES_TO_PAUSE } from "./LoginPool.ts"

/**
 * Who a lookup is for: a browser on our site by its cookie (Edge.ts), a script or an agent on /mcp by its IP, or a
 * Telegram customer by their account.
 */
export interface Visitor {
  /** "browser:<cookie>", "ip:<address>", or "account:<id>". */
  readonly key: string
  /** Their IP (an IPv6 /64, RateLimit.clientBucket), which new logins are capped by; none for Telegram. */
  readonly ip?: string | undefined
}

/** The visitor of the request in hand (Edge.ts, the bot, /mcp); none for the server's own work. */
export const CurrentVisitor = Context.Reference<Visitor | undefined>("luckout/CurrentVisitor", {
  defaultValue: () => undefined
})

export const DEFAULT_LOOKUPS: LookupSettings = {
  enabled: true,
  perVisitor: 20,
  newPerIpMinute: 5,
  newPerIpHour: 30,
  newPerMinute: 30,
  idleMinutes: 30,
  maxKept: 5_000,
  pauseMinutes: 10,
  shared: { purchase: 24, browse: 16, firstView: 6, unlisted: 3 }
}

/** A purchase's price check may take a visitor's login this far: Bitrefill allows 30, 2 spare. */
export const PURCHASE_LOOKUPS = 28

export class Lookups extends Context.Service<Lookups, {
  /** The settings in force. */
  settings(): LookupSettings
  readonly view: Effect.Effect<AdminLookups>
  /** An admin's new settings, saved and in force at once. */
  save(next: LookupSettings, by: string): Effect.Effect<AdminLookups>
  /**
   * The visitor's own login for one lookup, counted against it, or undefined: use the shared allowance instead (off,
   * this visitor's minute used up, or no new login allowed now). `purchase` may use the login up to PURCHASE_LOOKUPS.
   */
  login(visitor: Visitor, purchase: boolean): Effect.Effect<string | undefined>
  /** Bitrefill no longer takes the visitor's login: dropped, so the next lookup gets a new one. */
  drop(visitor: Visitor): void
  /** A visitor's lookup went to the shared allowance. */
  shared(): void
}>()("luckout/Lookups") {
  static readonly layer = Layer.effect(
    Lookups,
    Effect.gen(function*() {
      const prices = yield* PriceClient
      const settings = yield* savedSettings({
        key: "lookups",
        schema: LookupSettings,
        defaults: DEFAULT_LOOKUPS,
        name: "Bitrefill price lookups"
      })
      const pool = loginPool({
        mint: prices.mint,
        alerts: yield* Alerts,
        limits: () => {
          const s = settings.get()
          return { ...s, perMinute: s.perVisitor, newPerOwnerMinute: s.newPerIpMinute, newPerOwnerHour: s.newPerIpHour }
        },
        paused: (failures, why, minutes) => ({
          kind: "warning",
          title: "Bitrefill price logins paused",
          text:
            `Bitrefill refused or didn't answer ${failures} price logins in a row, so I make no new ones for ${minutes} minutes. Price lookups use the shared login meanwhile.`,
          details: [["Error", why]]
        })
      })

      const view = Effect.map(
        pool.stats,
        (stats) => new AdminLookups({ settings: settings.get(), defaults: DEFAULT_LOOKUPS, stats })
      )

      return Lookups.of({
        settings: settings.get,
        view,
        save: (next, by) =>
          Effect.gen(function*() {
            yield* settings.save(next, by)
            pool.resume()
            return yield* view
          }),
        login: (visitor, purchase) =>
          pool.login({ key: visitor.key, owner: visitor.ip }, purchase ? PURCHASE_LOOKUPS : undefined),
        drop: (visitor) => pool.drop(visitor.key),
        shared: pool.shared
      })
    })
  )
}
