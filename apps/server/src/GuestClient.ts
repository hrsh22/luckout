import { BitrefillUnavailable } from "@luckout/api"
import { Config, Context, Effect, Layer, Option, Redacted, Schedule, Schema, Semaphore } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { SqlClient } from "effect/sql"
import { type Alert, Alerts } from "./Alerts.ts"
import { SealKey, sealWith, unsealWith } from "./Seal.ts"
import { readSetting, writeSetting } from "./Settings.ts"

// Our Bitrefill guest clients (ADR-0012). Bitrefill registers a client for anyone who asks, and its secret lapses after
// 90 days with no way to renew it in place, so renewing is registering a new one. The server keeps every client it
// registered until its secret lapses. The newest logs in as a guest, prices cards and starts new Bitrefill Connections;
// an older one only refreshes the Connections made under it (Connect.ts). A new one is registered once the newest has 60
// days or less left, about every 30 days, so a Connection lasts 60 to 90 days, and our own guest login never nears an end.
// They're kept in the settings (`bitrefill_clients`), each secret sealed. The .env's client is only the first seed.

export const MCP_RESOURCE = "https://api.bitrefill.com/mcp"

export interface Client {
  readonly id: string
  readonly secret: string
  /** When its secret lapses, in seconds since 1970, as Bitrefill gives it (0: never); unknown for a seed without one. */
  readonly expiresAt?: number | undefined
}

/** The newest client is renewed with this little left. */
export const RENEW_AHEAD_MS = 60 * 86_400_000
/** At most one registration an hour, whatever asks for it, so a Bitrefill outage can't set off a storm. */
const TRY_GAP_MS = 60 * 60_000

const Saved = Schema.Array(
  Schema.Struct({ id: Schema.String, secret: Schema.String, expiresAt: Schema.NullOr(Schema.Number) })
)
const Registered = Schema.Struct({
  client_id: Schema.String,
  client_secret: Schema.String,
  client_secret_expires_at: Schema.Number
})
const Token = Schema.Struct({ access_token: Schema.String, expires_in: Schema.Number })

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
const lapsed = (c: Client, now: number) => !!c.expiresAt && c.expiresAt * 1000 <= now
const day = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 10)
/** The newest client wants renewing: its end isn't known, or it's 60 days or less away. */
export const renewalDue = (c: Client, now: number) =>
  c.expiresAt === undefined || (c.expiresAt !== 0 && c.expiresAt * 1000 - now <= RENEW_AHEAD_MS)
const why = (c: Client, now: number) =>
  c.expiresAt === undefined
    ? "the newest client's end isn't known"
    : `the newest client ends in ${Math.max(0, Math.ceil((c.expiresAt * 1000 - now) / 86_400_000))} day(s)`

/** What the admins hear when renewing failed: why, and how long the newest client still lasts. */
export const renewalFailed = (reason: string, newest: Client, now: number): Alert => {
  const failed = { title: "Renewing the Bitrefill login failed", details: [["Error", reason]] } as const
  if (!newest.expiresAt) {
    return {
      ...failed,
      kind: "warning",
      text: "I'll try again tomorrow.",
      todo: "If it keeps failing, see deploy/RUNBOOK.md."
    }
  }
  const days = Math.ceil((newest.expiresAt * 1000 - now) / 86_400_000)
  return lapsed(newest, now)
    ? {
      ...failed,
      kind: "urgent",
      text: `The login we use expired on ${day(newest.expiresAt)}, so no card can be bought until it renews.`,
      todo: "Renew it by hand (deploy/RUNBOOK.md)."
    }
    : {
      ...failed,
      kind: "warning",
      text: `The login we use still works until ${day(newest.expiresAt)}, ${
        days === 1 ? "1 day" : `${days} days`
      } from now. I'll try again tomorrow.`,
      todo: "Nothing yet. If it keeps failing, see deploy/RUNBOOK.md."
    }
}

/** One set of our clients (see above): which setting keeps them, and whether the .env seeds them and customers connect through them. */
interface Clients {
  readonly setting: string
  /** The client name Bitrefill shows, after BITREFILL_CLIENT_NAME ("Luckout"). */
  readonly suffix: string
  /** The .env's BITREFILL_CLIENT_ID and BITREFILL_CLIENT_SECRET seed it, and BITREFILL_REDIRECT_URI lets customers connect through it. */
  readonly fromEnv: boolean
  /** What the admins hear it called. */
  readonly what: string
}

const clientsOf = (o: Clients) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const alerts = yield* Alerts
    const key = yield* SealKey
    const restUrl = yield* Config.String("BITREFILL_API_URL").pipe(Config.withDefault("https://api.bitrefill.com/v2"))
    const name = `${yield* Config.String("BITREFILL_CLIENT_NAME").pipe(Config.withDefault("Luckout"))}${o.suffix}`
    const fromEnv = <A>(c: Config.Config<A>) => o.fromEnv ? Config.option(c) : Config.succeed(Option.none<A>())
    const redirectUri = yield* fromEnv(Config.String("BITREFILL_REDIRECT_URI"))
    const seedId = yield* fromEnv(Config.String("BITREFILL_CLIENT_ID"))
    const seedSecret = yield* fromEnv(Config.Redacted("BITREFILL_CLIENT_SECRET"))
    // Seconds since 1970, as Bitrefill gives it. Milliseconds, NaN or Infinity stop the server at start, like any other
    // value that isn't one, rather than putting the renewal off for ever.
    const seedExpiry = yield* fromEnv(Config.schema(
      Schema.Finite.check(Schema.isLessThanOrEqualTo(1e11, { message: "seconds since 1970, not milliseconds" })),
      "BITREFILL_CLIENT_SECRET_EXPIRES_AT"
    ))
    const http = (yield* HttpClient.HttpClient).pipe(HttpClient.timeout("15 seconds"))
    const aad = (id: string) => `bitrefill-client:${id}`

    const saved = Option.isSome(key)
      ? yield* readSetting(o.setting, Saved, []).pipe(Effect.provideService(SqlClient.SqlClient, sql))
      : []
    /** Oldest first, the newest last. */
    let clients: ReadonlyArray<Client> = saved.length > 0
      ? saved.map((c) => ({
        id: c.id,
        secret: String(unsealWith(Option.getOrThrow(key), aad(c.id), c.secret)),
        expiresAt: c.expiresAt ?? undefined
      }))
      : Option.isSome(seedId)
      ? [{
        id: seedId.value,
        secret: Option.match(seedSecret, { onNone: () => "", onSome: Redacted.value }),
        expiresAt: Option.getOrUndefined(seedExpiry)
      }]
      : []

    /** A guest login with `c`, or "invalid_client" once Bitrefill no longer takes it. Never the reply in an error: it holds the token. */
    const tokenFor = (c: Client) =>
      HttpClientRequest.post(new URL("/oauth/mcp/token", restUrl).href).pipe(
        HttpClientRequest.bodyUrlParams({
          grant_type: "client_credentials",
          client_id: c.id,
          client_secret: c.secret,
          scope: "mcp",
          resource: MCP_RESOURCE
        }),
        http.execute,
        Effect.flatMap((r): Effect.Effect<typeof Token.Type | "invalid_client", unknown> =>
          r.status === 200
            ? Effect.mapError(Effect.flatMap(r.json, Schema.decodeUnknownEffect(Token)), () => "an unreadable reply")
            : Effect.flatMap(
              Effect.orElseSucceed(r.json, () => undefined),
              (body) =>
                (body as { error?: unknown } | undefined)?.error === "invalid_client"
                  ? Effect.succeed("invalid_client" as const)
                  : Effect.fail(`HTTP ${r.status}`)
            )
        ),
        Effect.mapError((e) =>
          new BitrefillUnavailable({
            message: `Bitrefill guest login failed: ${typeof e === "string" ? e : "no answer"}`
          })
        )
      )

    const register = HttpClientRequest.post(new URL("/oauth/mcp/register", restUrl).href).pipe(
      HttpClientRequest.bodyJsonUnsafe({
        client_name: name,
        token_endpoint_auth_method: "client_secret_post",
        // With our callback registered, customers can connect their own Bitrefill accounts through it (Connect.ts).
        ...(Option.isSome(redirectUri)
          ? {
            grant_types: ["client_credentials", "authorization_code", "refresh_token"],
            redirect_uris: [redirectUri.value]
          }
          : { grant_types: ["client_credentials"], redirect_uris: [] })
      }),
      http.execute,
      Effect.flatMap((r) =>
        r.status >= 200 && r.status < 300
          ? Effect.mapError(
            Effect.flatMap(r.json, Schema.decodeUnknownEffect(Registered)),
            () => "an unreadable reply"
          )
          : Effect.fail(`HTTP ${r.status}`)
      ),
      Effect.map((r): Client => ({
        id: r.client_id,
        secret: r.client_secret,
        expiresAt: r.client_secret_expires_at
      })),
      Effect.mapError((e) =>
        new BitrefillUnavailable({
          message: `Bitrefill's registration failed: ${typeof e === "string" ? e : "no answer"}`
        })
      )
    )

    let login: { readonly client: string; readonly token: string; readonly until: number } | undefined
    const keepLogin = (client: string, t: typeof Token.Type) =>
      void (login = { client, token: t.access_token, until: Date.now() + (t.expires_in - 300) * 1000 })

    // One renewal at a time; one that finds the newest already renewed by another (`wanted` no longer holds) does nothing.
    // ponytail: the hourly gate is in memory, so a restart may try again sooner; one server process (ADR-0006).
    const lock = Semaphore.makeUnsafe(1)
    let triedAt = 0
    const renew = (reason: string, wanted: (newest: Client) => boolean) =>
      lock.withPermits(1)(Effect.gen(function*() {
        const newest = clients.at(-1)
        if (newest && !wanted(newest)) return newest
        if (Date.now() - triedAt < TRY_GAP_MS) {
          return yield* new BitrefillUnavailable({
            message: `renewing the Bitrefill login was tried within the hour (${reason})`
          })
        }
        triedAt = Date.now()
        return yield* Effect.gen(function*() {
          if (Option.isNone(key)) {
            return yield* new BitrefillUnavailable({
              message: "REDEMPTION_KEY isn't set, so a new client can't be kept"
            })
          }
          const next = yield* register
          const t = yield* tokenFor(next)
          if (t === "invalid_client") {
            return yield* new BitrefillUnavailable({ message: "Bitrefill refused the new client's login" })
          }
          // Saved before it's used, with every client not yet lapsed: Connections made under them still refresh with them.
          const kept = [...clients.filter((c) => !lapsed(c, Date.now())), next]
          yield* writeSetting(
            o.setting,
            Saved,
            kept.map((c) => ({
              id: c.id,
              secret: sealWith(key.value, aad(c.id), c.secret),
              expiresAt: c.expiresAt ?? null
            })),
            "server"
          ).pipe(Effect.provideService(SqlClient.SqlClient, sql))
          clients = kept
          keepLogin(next.id, t)
          yield* alerts.admin({
            kind: "info",
            title: `${capital(o.what)} ${newest ? "renewed" : "registered"}`,
            text: `The new one lasts until ${day(next.expiresAt!)}. Nothing to do.`,
            details: [["Why now", reason]]
          })
          return next
        }).pipe(Effect.tapError((e) =>
          alerts.admin(
            newest && o.fromEnv
              ? renewalFailed(e.message, newest, Date.now())
              : {
                kind: "warning",
                title: `${newest ? "Renewing" : "Registering"} ${o.what} failed`,
                text: "I'll try again within the hour.",
                details: [["Error", e.message]]
              }
          )
        ))
      }))

    const token = (renew_ = false) =>
      Effect.suspend(() => {
        const c = clients.at(-1)
        if (!c) {
          return Effect.fail(
            new BitrefillUnavailable({ message: "There's no Bitrefill guest client (BITREFILL_CLIENT_ID)" })
          )
        }
        if (!renew_ && login?.client === c.id && login.until > Date.now()) return Effect.succeed(login.token)
        return tokenFor(c).pipe(
          Effect.flatMap((t) =>
            t !== "invalid_client" ?
              Effect.succeed([c, t] as const) :
              renew("Bitrefill refused the newest client", (n) => n.id === c.id).pipe(
                Effect.flatMap((next) => Effect.map(tokenFor(next), (t) => [next, t] as const))
              )
          ),
          Effect.flatMap(([used, t]) =>
            t === "invalid_client"
              ? Effect.fail(new BitrefillUnavailable({ message: "Bitrefill refused our guest login" }))
              : Effect.sync(() => (keepLogin(used.id, t), t.access_token))
          )
        )
      })

    /**
     * A new login of its own for each caller, with the newest client, registering the first one if there's none yet.
     * Bitrefill gives every login its own 30 calls a minute (LoginPool.ts).
     */
    const mint = () =>
      Effect.gen(function*() {
        const c = clients.at(-1) ?? (yield* renew("the first login asked for", () => true))
        const t = yield* tokenFor(c)
        const got = t !== "invalid_client" ? t : yield* Effect.flatMap(
          renew("Bitrefill refused the newest client", (n) => n.id === c.id),
          tokenFor
        )
        if (got === "invalid_client") {
          return yield* new BitrefillUnavailable({ message: `Bitrefill refused the newest client's login (${o.what})` })
        }
        return { token: got.access_token, expiresIn: got.expires_in }
      })

    // Daily, and at each start: the newest is renewed once it has 60 days or less left. A failure has told the admins.
    // A set with no client yet has nothing to renew: the price client registers its first one when first needed.
    const check = Effect.suspend(() => {
      const newest = clients.at(-1)
      return newest && renewalDue(newest, Date.now())
        ? Effect.ignore(renew(why(newest, Date.now()), (n) => renewalDue(n, Date.now())))
        : Effect.void
    })
    yield* check.pipe(Effect.repeat(Schedule.spaced("1 day")), Effect.forkScoped)

    return {
      newest: () => clients.at(-1),
      byId: (id: string) => clients.find((c) => c.id === id && !lapsed(c, Date.now())),
      token,
      mint
    }
  })

export class GuestClient extends Context.Service<GuestClient, {
  /** The newest client: guest logins, orders and new Connections. None without one in the .env or the settings. */
  newest(): Client | undefined
  /** A client still kept, by id, to refresh the Connections made under it; none once its secret has lapsed. */
  byId(id: string): Client | undefined
  /**
   * A guest login with the newest client, kept while it lasts (6 hours, renewed 5 minutes early), or a new one (`renew`,
   * after Bitrefill stopped taking it). A client Bitrefill refuses is renewed at once, at most once an hour.
   */
  token(renew?: boolean): Effect.Effect<string, BitrefillUnavailable>
  /** A new guest login of its own, and how many seconds it lasts: a customer's, for their orders (OrderLogins.ts). */
  mint(): Effect.Effect<{ readonly token: string; readonly expiresIn: number }, BitrefillUnavailable>
}>()("luckout/GuestClient") {
  static readonly layer = Layer.effect(
    GuestClient,
    Effect.map(
      clientsOf({ setting: "bitrefill_clients", suffix: "", fromEnv: true, what: "Bitrefill login" }),
      (c) => GuestClient.of({ newest: c.newest, byId: c.byId, token: c.token, mint: c.mint })
    )
  ).pipe(Layer.provide(FetchHttpClient.layer))
}

/**
 * Our second client, only for visitors' price lookups (Lookups.ts): its own registration, so whatever Bitrefill does
 * about the many logins it makes can't touch the client that buys. Kept in `bitrefill_price_clients`, renewed the same
 * way, and registered by itself the first time a lookup needs it.
 */
export class PriceClient extends Context.Service<PriceClient, {
  /** A new guest login, and how many seconds it lasts. */
  mint(): Effect.Effect<{ readonly token: string; readonly expiresIn: number }, BitrefillUnavailable>
}>()("luckout/PriceClient") {
  static readonly layer = Layer.effect(
    PriceClient,
    Effect.map(
      clientsOf({
        setting: "bitrefill_price_clients",
        suffix: " prices",
        fromEnv: false,
        what: "Bitrefill's price client"
      }),
      (c) => PriceClient.of({ mint: c.mint })
    )
  ).pipe(Layer.provide(FetchHttpClient.layer))
}
