import { LoginStats } from "@luckout/api"
import { Clock, Deferred, Effect, Exit, type Schema } from "effect"
import { SqlClient } from "effect/sql"
import { type Alert, Alerts } from "./Alerts.ts"
import type { BitrefillUnavailable } from "@luckout/api"
import { readSetting, writeSetting } from "./Settings.ts"

// A pool of Bitrefill guest logins, one for each visitor (Lookups.ts) or customer (OrderLogins.ts). Bitrefill gives
// every login its own 30 calls a minute, so one person's calls never use up anyone else's.
//
// What keeps it safe: a login stops at its calls a minute, new logins are capped per owner (an IP, or the customer) and
// for everyone together, logins go once idle or past the most kept, and three failed logins in a row stop new ones for
// a while, telling the admins once. Whoever gets no login of their own uses the shared one, as before.
// ponytail: in memory, one process (ADR-0006). A restart drops the logins; people get new ones as they need them.

/** What a pool may do, from its admin settings. */
export interface PoolLimits {
  readonly enabled: boolean
  /** A login's calls a minute, unless the caller asks for more (a purchase's price check). */
  readonly perMinute: number
  /** New logins one owner may get in a minute, and in an hour. */
  readonly newPerOwnerMinute: number
  readonly newPerOwnerHour: number
  /** New logins a minute for everyone together. */
  readonly newPerMinute: number
  readonly idleMinutes: number
  readonly maxKept: number
  readonly pauseMinutes: number
}

/** Who a login is for. */
export interface Holder {
  /** "browser:<cookie>", "ip:<address>", "account:<id>"... */
  readonly key: string
  /** Who new logins are capped by (an IP, or the customer); none: only everyone's cap. */
  readonly owner?: string | undefined
}

/** Failed logins in a row that pause new ones. */
export const FAILURES_TO_PAUSE = 3
const MINUTE = 60_000
const HOUR = 60 * MINUTE

interface Login {
  readonly token: string
  /** Bitrefill's end for it, 5 minutes early. */
  readonly until: number
  /** When its calls were sent, the last minute's. */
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

export interface Pool {
  /**
   * The holder's own login for one call, counted against it, or undefined: use the shared one instead (off, its minute
   * used up, or no new login allowed now). `cap` raises the login's calls a minute for this call (never past 28).
   */
  login(holder: Holder, cap?: number): Effect.Effect<string | undefined>
  /** Bitrefill no longer takes the holder's login: dropped, so the next call gets a new one. */
  drop(key: string): void
  /** A call went to the shared login instead. */
  shared(): void
  /** An admin changed the settings: any pause from before ends, so logins are tried again. */
  resume(): void
  readonly stats: Effect.Effect<LoginStats>
}

export const loginPool = (o: {
  readonly mint: () => Effect.Effect<{ readonly token: string; readonly expiresIn: number }, BitrefillUnavailable>
  readonly limits: () => PoolLimits
  readonly alerts: Alerts["Service"]
  /** What the admins hear when new logins pause: "Bitrefill refused or didn't answer 3 price logins in a row (…)…". */
  readonly paused: (failures: number, why: string, minutes: number) => Alert
}): Pool => {
  /** Each holder's login, the one used longest ago first (re-added on use). */
  const logins = new Map<string, Login>()
  /** Logins being made, so a holder's calls at once share one. */
  const making = new Map<string, Deferred.Deferred<Login | undefined>>()
  /** When each owner got their new logins, the last hour's. */
  const byOwner = new Map<string, Array<number>>()
  /** When anyone got a new login, the last minute's. */
  let made: Array<number> = []
  let failures = 0
  let pausedUntil = 0
  /** The admins were told about this run of failures. */
  let told = false
  let sweptAt = 0
  const counts = { made: perMinute(), own: perMinute(), shared: perMinute(), failed: perMinute() }

  const idle = (l: Login, now: number) => l.until <= now || now - l.used > o.limits().idleMinutes * MINUTE
  const keep = (key: string, l: Login, now: number) => {
    l.used = now
    logins.delete(key)
    logins.set(key, l)
    // Over the cap, the one used longest ago goes.
    while (logins.size > o.limits().maxKept) logins.delete(logins.keys().next().value!)
  }
  /** Idle and ended logins go, and owners with no recent new login, at most once a minute. */
  const sweep = (now: number) => {
    if (now - sweptAt < MINUTE) return
    sweptAt = now
    for (const [k, l] of logins) if (idle(l, now)) logins.delete(k)
    for (const [owner, at] of byOwner) {
      const recent = at.filter((t) => t > now - HOUR)
      if (recent.length === 0) byOwner.delete(owner)
      else byOwner.set(owner, recent)
    }
  }
  const live = (key: string, now: number) => {
    const l = logins.get(key)
    if (l && idle(l, now)) {
      logins.delete(key)
      return undefined
    }
    return l
  }

  /** Whether a new login is allowed now, for `owner`: the owner's minute and hour, everyone's minute, and no pause. */
  const mayMake = (owner: string | undefined, now: number) => {
    const limits = o.limits()
    if (now < pausedUntil) return false
    made = made.filter((t) => t > now - MINUTE)
    if (made.length >= limits.newPerMinute) return false
    if (owner === undefined) return true
    const at = (byOwner.get(owner) ?? []).filter((t) => t > now - HOUR)
    return at.length < limits.newPerOwnerHour && at.filter((t) => t > now - MINUTE).length < limits.newPerOwnerMinute
  }
  const noteMade = (owner: string | undefined, now: number) => {
    made.push(now)
    counts.made.add(now)
    if (owner !== undefined) byOwner.set(owner, [...(byOwner.get(owner) ?? []).filter((t) => t > now - HOUR), now])
  }

  const failed = (why: string) =>
    Effect.gen(function*() {
      const now = yield* Clock.currentTimeMillis
      counts.failed.add(now)
      failures += 1
      if (failures < FAILURES_TO_PAUSE || now < pausedUntil) return
      // Once the pause ends one login is tried; failing again pauses again, told only the first time.
      const minutes = o.limits().pauseMinutes
      pausedUntil = now + minutes * MINUTE
      if (told) return
      told = true
      yield* o.alerts.admin(o.paused(failures, why, minutes))
    })

  /** A new login for the holder, or undefined if none may be made now or Bitrefill gave none. */
  const make = (holder: Holder, now: number): Effect.Effect<Login | undefined> =>
    Effect.suspend(() => {
      const waiting = making.get(holder.key)
      if (waiting) return Deferred.await(waiting)
      if (!mayMake(holder.owner, now)) return Effect.succeed(undefined)
      noteMade(holder.owner, now)
      const done = Deferred.makeUnsafe<Login | undefined>()
      making.set(holder.key, done)
      return o.mint().pipe(
        Effect.flatMap((t) =>
          Effect.map(Clock.currentTimeMillis, (at): Login | undefined => {
            failures = 0
            told = false
            // A login under 5 minutes long isn't worth keeping (Bitrefill's are 6 hours).
            if (t.expiresIn <= 300) return undefined
            const l: Login = { token: t.token, until: at + (t.expiresIn - 300) * 1000, sent: [], used: at }
            keep(holder.key, l, at)
            return l
          })
        ),
        Effect.catch((e) => Effect.as(failed(e.message), undefined)),
        Effect.onExit((exit) => {
          making.delete(holder.key)
          return Deferred.done(done, Exit.isSuccess(exit) ? exit : Exit.succeed(undefined))
        })
      )
    })

  const login = (holder: Holder, cap?: number) =>
    Effect.gen(function*() {
      const limits = o.limits()
      if (!limits.enabled) return undefined
      const now = yield* Clock.currentTimeMillis
      sweep(now)
      const l = live(holder.key, now) ?? (yield* make(holder, now))
      if (!l) return undefined
      l.sent = l.sent.filter((t) => t > now - MINUTE)
      if (l.sent.length >= Math.max(cap ?? 0, limits.perMinute)) return undefined
      l.sent.push(now)
      keep(holder.key, l, now)
      counts.own.add(now)
      return l.token
    })

  const stats = Effect.map(Clock.currentTimeMillis, (now) =>
    new LoginStats({
      active: logins.size,
      newLastMinute: counts.made.since(now, 1),
      newLastHour: counts.made.since(now, 60),
      ownLastHour: counts.own.since(now, 60),
      sharedLastHour: counts.shared.since(now, 60),
      failedLastHour: counts.failed.since(now, 60),
      ...(now < pausedUntil ? { pausedUntil } : {})
    }))

  return {
    login,
    drop: (key) => void logins.delete(key),
    shared: () => counts.shared.add(Date.now()),
    resume: () => {
      pausedUntil = 0
      failures = 0
      told = false
    },
    stats
  }
}

/** Each field and its value, one level of nesting flattened: "shared.browse". */
const fields = (s: object): Array<readonly [string, unknown]> =>
  Object.entries(s).flatMap(([k, v]) =>
    v !== null && typeof v === "object"
      ? Object.entries(v).map(([kk, vv]) => [`${k}.${kk}`, vv] as const)
      : [[k, v] as const]
  )
/** What changed, for the admins: "per visitor 20 → 25, shared browse 16 → 12". */
export const changes = (was: object, now: object) => {
  const before = new Map(fields(was))
  return fields(now).filter(([k, v]) => before.get(k) !== v).map(([k, v]) =>
    `${k.replace(/\./g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase()} ${String(before.get(k))} → ${String(v)}`
  )
}

/**
 * A pool's admin settings, saved under `key` in the settings and in force at once: the database's at start, or the
 * defaults. Saving tells the admins what changed, as "<by> changed <name>: …".
 */
export const savedSettings = <A extends object, I>(o: {
  readonly key: string
  readonly schema: Schema.Codec<A, I>
  readonly defaults: A
  readonly name: string
}) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const alerts = yield* Alerts
    let current = yield* readSetting(o.key, o.schema, o.defaults)
    return {
      get: () => current,
      save: (next: A, by: string) =>
        Effect.gen(function*() {
          const was = current
          current = yield* writeSetting(o.key, o.schema, next, by).pipe(Effect.provideService(SqlClient.SqlClient, sql))
          const changed = changes(was, current)
          if (changed.length > 0) {
            yield* alerts.admin({
              kind: "change",
              title: `${o.name} changed`,
              by,
              text: `changed ${changed.join(", ")}.`,
              links: [{ label: "Admin", page: "/admin" }]
            })
          }
        })
    }
  })
