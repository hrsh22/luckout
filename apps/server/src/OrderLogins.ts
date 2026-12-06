import { AdminOrderLogins, OrderLoginSettings } from "@luckout/api"
import { Context, Effect, Layer } from "effect"
import { Alerts } from "./Alerts.ts"
import { GuestClient } from "./GuestClient.ts"
import { loginPool, savedSettings } from "./LoginPool.ts"

// Whose login a guest order goes on (ADR-0012). Each customer's orders and delivery checks go on a guest login of their
// own (LoginPool.ts), made by our order client (GuestClient.ts), so however many cards are on their way for everyone,
// each customer's are checked at their own pace. Whoever gets no login of their own uses the one shared guest login, as
// before, its delivery checks spaced out (`sharedPolls`). An order on the customer's own Bitrefill account (Connect.ts)
// uses that account's login instead.

export const DEFAULT_ORDER_LOGINS: OrderLoginSettings = {
  enabled: true,
  perCustomer: 24,
  newPerCustomerHour: 10,
  newPerMinute: 30,
  idleMinutes: 30,
  maxKept: 2_000,
  pauseMinutes: 10,
  sharedPolls: 20
}

export class OrderLogins extends Context.Service<OrderLogins, {
  /** The settings in force. */
  settings(): OrderLoginSettings
  readonly view: Effect.Effect<AdminOrderLogins>
  /** An admin's new settings, saved and in force at once. */
  save(next: OrderLoginSettings, by: string): Effect.Effect<AdminOrderLogins>
  /**
   * The customer's own login for one call, counted against it, or undefined: use the shared guest login instead (off,
   * their minute used up, or no new login allowed now).
   */
  login(account: string): Effect.Effect<string | undefined>
  /** Bitrefill no longer takes the customer's login: dropped, so the next call gets a new one. */
  drop(account: string): void
  /** A customer's call went to the shared guest login. */
  shared(): void
}>()("luckout/OrderLogins") {
  static readonly layer = Layer.effect(
    OrderLogins,
    Effect.gen(function*() {
      const client = yield* GuestClient
      const settings = yield* savedSettings({
        key: "order_logins",
        schema: OrderLoginSettings,
        defaults: DEFAULT_ORDER_LOGINS,
        name: "Bitrefill order logins"
      })
      const pool = loginPool({
        mint: client.mint,
        alerts: yield* Alerts,
        limits: () => {
          const s = settings.get()
          return {
            ...s,
            perMinute: s.perCustomer,
            newPerOwnerMinute: s.newPerCustomerHour,
            newPerOwnerHour: s.newPerCustomerHour
          }
        },
        paused: (failures, why, minutes) => ({
          kind: "warning",
          title: "Bitrefill order logins paused",
          text:
            `Bitrefill refused or didn't answer ${failures} order logins in a row, so I make no new ones for ${minutes} minutes. Orders use the shared guest login meanwhile.`,
          details: [["Error", why]]
        })
      })
      const key = (account: string) => `account:${account}`

      const view = Effect.map(
        pool.stats,
        (stats) => new AdminOrderLogins({ settings: settings.get(), defaults: DEFAULT_ORDER_LOGINS, stats })
      )

      return OrderLogins.of({
        settings: settings.get,
        view,
        save: (next, by) =>
          Effect.gen(function*() {
            yield* settings.save(next, by)
            pool.resume()
            return yield* view
          }),
        login: (account) => pool.login({ key: key(account), owner: key(account) }),
        drop: (account) => pool.drop(key(account)),
        shared: pool.shared
      })
    })
  )
}
