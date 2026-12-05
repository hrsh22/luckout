import { AdminLookups, type LookupSettings, LookupSettings as LookupSettingsSchema, LookupStats } from "@luckout/api"
import { Clock, Context, Deferred, Effect, Exit, Layer } from "effect"
import { SqlClient } from "effect/sql"
import { Alerts } from "./Alerts.ts"
import { PriceClient } from "./GuestClient.ts"
import { readSetting, writeSetting } from "./Settings.ts"

// Who Bitrefill's price lookups are made for (ADR-0012). Every login gets 30 lookups a minute from Bitrefill, so each
// visitor gets a guest login of their own, made by our price client (GuestClient.ts) the first time they need a price no
// one has looked up lately: one visitor's lookups never use up anyone else's. The browser never sees the login, only
// the cookie that names it (Edge.ts). Prices themselves aren't personal and stay cached for everyone (Bitrefill.ts),
// so a login is only used for a card no one priced lately.
//
// What keeps it safe: a visitor's login stops at `perVisitor` lookups a minute (their purchase may go to 28), new logins
// are capped per IP and for everyone together, logins go after `idleMinutes` or past `maxKept`, and three failed logins
// in a row stop new ones for `pauseMinutes`. Whoever gets no login of their own is served by the shared allowance on
// our API key, as before. Admins change all of it from the admin panel; it's saved in the settings and in force at once.
// ponytail: in memory, one process (ADR-0006). A restart drops the logins; visitors get new ones as they need them.

/** Who a lookup is for: a browser by its cookie, by its IP until it has one, or a Telegram customer by their account. */
export interface Visitor {
  /** "browser:<cookie>", "ip:<address>", or "account:<id>". */
  readonly key: string
  /** Their IP (an IPv6 /64, RateLimit.clientBucket), which new logins are capped by; none for Telegram. */
  readonly ip?: string | undefined
  /** The cookie a browser without one is about to get: a login it uses is kept under that too. */
  readonly newId?: string | undefined
  /** Set once a login served the request, so the answer gives the browser its cookie. */
  used?: boolean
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
/** Failed logins in a row that pause new ones. */
export const FAILURES_TO_PAUSE = 3
const MINUTE = 60_000
const HOUR = 60 * MINUTE

interface Login {
  readonly token: string
  /** Bitrefill's end for it, 5 minutes early. */
  readonly until: number
  /** When its lookups were sent, the last minute's. */
  sent: Array<number>
  /** When it was last used. */
  used: number
}

/** How many a minute, for the last hour. */
const perMinute = () => {
  const counts = new Map<number, number>()
  return {
    add(now: number) {
      const m = Math.floor(now / MINUTE)
      counts.set(m, (counts.get(m) ?? 0) + 1)
      if (counts.size > 61) { for (const k of counts.keys()) if (k <= m - 60) counts.delete(k) }
    },
    /** In the last `minutes` whole minutes, this one included. */
    since(now: number, minutes: number) {
      const m = Math.floor(now / MINUTE)
      let n = 0
      for (const [k, v] of counts) if (k > m - minutes) n += v
      return n
    }
  }
}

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
      const sql = yield* SqlClient.SqlClient
      const alerts = yield* Alerts
      const prices = yield* PriceClient
      let current = yield* readSetting("lookups", LookupSettingsSchema, DEFAULT_LOOKUPS).pipe(
        Effect.provideService(SqlClient.SqlClient, sql)
      )

      /** Each visitor's login, the one used longest ago first (re-added on use). Several keys may share one. */
      const logins = new Map<string, Login>()
      /** Logins being made, so a visitor's requests at once share one. */
      const making = new Map<string, Deferred.Deferred<Login | undefined>>()
      /** When each IP got its new logins, the last hour's. */
      const byIp = new Map<string, Array<number>>()
      /** When anyone got a new login, the last minute's. */
      let made: Array<number> = []
      let failures = 0
      let pausedUntil = 0
      /** The admins were told about this run of failures. */
      let told = false
      let sweptAt = 0
      const counts = { made: perMinute(), own: perMinute(), shared: perMinute(), failed: perMinute() }

      const keep = (key: string, l: Login, now: number) => {
        l.used = now
        logins.delete(key)
        logins.set(key, l)
        // Over the cap, the one used longest ago goes.
        while (logins.size > current.maxKept) logins.delete(logins.keys().next().value!)
      }
      /** Idle and ended logins go, and IPs with no recent new login, at most once a minute. */
      const sweep = (now: number) => {
        if (now - sweptAt < MINUTE) return
        sweptAt = now
        for (const [k, l] of logins) if (l.until <= now || now - l.used > current.idleMinutes * MINUTE) logins.delete(k)
        for (const [ip, at] of byIp) {
          const recent = at.filter((t) => t > now - HOUR)
          if (recent.length === 0) byIp.delete(ip)
          else byIp.set(ip, recent)
        }
      }
      const live = (key: string, now: number) => {
        const l = logins.get(key)
        if (l && (l.until <= now || now - l.used > current.idleMinutes * MINUTE)) {
          logins.delete(key)
          return undefined
        }
        return l
      }

      /** Whether a new login is allowed now, for `ip`: the IP's minute and hour, everyone's minute, and no pause. */
      const mayMake = (ip: string | undefined, now: number) => {
        if (now < pausedUntil) return false
        made = made.filter((t) => t > now - MINUTE)
        if (made.length >= current.newPerMinute) return false
        if (ip === undefined) return true
        const at = (byIp.get(ip) ?? []).filter((t) => t > now - HOUR)
        return at.length < current.newPerIpHour && at.filter((t) => t > now - MINUTE).length < current.newPerIpMinute
      }
      const noteMade = (ip: string | undefined, now: number) => {
        made.push(now)
        counts.made.add(now)
        if (ip !== undefined) byIp.set(ip, [...(byIp.get(ip) ?? []).filter((t) => t > now - HOUR), now])
      }

      const failed = (why: string) =>
        Effect.gen(function*() {
          const now = yield* Clock.currentTimeMillis
          counts.failed.add(now)
          failures += 1
          if (failures < FAILURES_TO_PAUSE || now < pausedUntil) return
          // Once the pause ends one login is tried; failing again pauses again, told only the first time.
          pausedUntil = now + current.pauseMinutes * MINUTE
          if (told) return
          told = true
          yield* alerts.admin(
            `Bitrefill refused or didn't answer ${failures} price logins in a row (${why}): no new ones for ${current.pauseMinutes} min. Lookups use the shared allowance meanwhile.`
          )
        })

      /** A new login for the visitor, or undefined if none may be made now or Bitrefill gave none. */
      const make = (visitor: Visitor, now: number): Effect.Effect<Login | undefined> =>
        Effect.suspend(() => {
          const waiting = making.get(visitor.key)
          if (waiting) return Deferred.await(waiting)
          if (!mayMake(visitor.ip, now)) return Effect.succeed(undefined)
          noteMade(visitor.ip, now)
          const done = Deferred.makeUnsafe<Login | undefined>()
          making.set(visitor.key, done)
          return prices.mint().pipe(
            Effect.flatMap((t) =>
              Effect.map(Clock.currentTimeMillis, (at): Login | undefined => {
                failures = 0
                told = false
                // A login under 5 minutes long isn't worth keeping (Bitrefill's are 6 hours).
                if (t.expiresIn <= 300) return undefined
                const l: Login = { token: t.token, until: at + (t.expiresIn - 300) * 1000, sent: [], used: at }
                keep(visitor.key, l, at)
                return l
              })
            ),
            Effect.catch((e) => Effect.as(failed(e.message), undefined)),
            Effect.onExit((exit) => {
              making.delete(visitor.key)
              return Deferred.done(done, Exit.isSuccess(exit) ? exit : Exit.succeed(undefined))
            })
          )
        })

      const login = (visitor: Visitor, purchase: boolean) =>
        Effect.gen(function*() {
          if (!current.enabled) return undefined
          const now = yield* Clock.currentTimeMillis
          sweep(now)
          const l = live(visitor.key, now) ?? (yield* make(visitor, now))
          if (!l) return undefined
          l.sent = l.sent.filter((t) => t > now - MINUTE)
          if (l.sent.length >= (purchase ? PURCHASE_LOOKUPS : current.perVisitor)) return undefined
          l.sent.push(now)
          keep(visitor.key, l, now)
          // A browser getting its cookie with this answer keeps the login it used under that cookie.
          if (visitor.newId) keep(`browser:${visitor.newId}`, l, now)
          visitor.used = true
          counts.own.add(now)
          return l.token
        })

      const view = Effect.map(Clock.currentTimeMillis, (now) =>
        new AdminLookups({
          settings: current,
          defaults: DEFAULT_LOOKUPS,
          stats: new LookupStats({
            active: new Set([...logins.values()].map((l) => l.token)).size,
            newLastMinute: counts.made.since(now, 1),
            newLastHour: counts.made.since(now, 60),
            ownLastHour: counts.own.since(now, 60),
            sharedLastHour: counts.shared.since(now, 60),
            failedLastHour: counts.failed.since(now, 60),
            ...(now < pausedUntil ? { pausedUntil } : {})
          })
        }))

      /** What changed, for the admins: "perVisitor 20 → 25, shared.browse 16 → 12". */
      const fields = (s: LookupSettings): Array<readonly [string, unknown]> => [
        ...Object.entries(s).filter(([k]) => k !== "shared"),
        ...Object.entries(s.shared).map(([k, v]) => [`shared.${k}`, v] as const)
      ]
      const changes = (was: LookupSettings, now: LookupSettings) => {
        const before = new Map(fields(was))
        return fields(now).filter(([k, v]) => before.get(k) !== v).map(([k, v]) =>
          `${k} ${String(before.get(k))} → ${String(v)}`
        )
      }

      const save = (next: LookupSettings, by: string) =>
        Effect.gen(function*() {
          const was = current
          current = yield* writeSetting("lookups", LookupSettingsSchema, next, by).pipe(
            Effect.provideService(SqlClient.SqlClient, sql)
          )
          // Any change ends a pause from before: an admin who just looked may want logins tried again.
          pausedUntil = 0
          failures = 0
          told = false
          const changed = changes(was, current)
          if (changed.length > 0) yield* alerts.admin(`${by} changed Bitrefill price lookups: ${changed.join(", ")}`)
          return yield* view
        })

      return Lookups.of({
        settings: () => current,
        view,
        save,
        login,
        drop: (visitor) => void logins.delete(visitor.key),
        shared: () => counts.shared.add(Date.now())
      })
    })
  )
}
