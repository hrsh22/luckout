import { BitrefillUnavailable, PurchaseInvalid } from "@luckout/api"
import { Config, Context, Effect, Layer, Option, Schedule, Schema, Semaphore } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { SqlClient } from "effect/sql"
import { createHash, randomBytes } from "node:crypto"
import { Bitrefill } from "./Bitrefill.ts"
import { type Client, GuestClient, MCP_RESOURCE } from "./GuestClient.ts"
import { SealKey, sealWith, unsealWith } from "./Seal.ts"

// Connect Bitrefill (ADR-0012): a customer logs in to their own Bitrefill account from our site, and from then
// on their cards are ordered on it, under its limits instead of a guest's. We still pay every invoice from the
// Pay Wallet. One Bitrefill Connection per account, its tokens sealed. An access token lasts 6 hours and a
// refresh token 7 days; a refresh token works once, and the reply carries the next one, saved before use. Each
// Connection is made, refreshed and revoked with the guest client it was made under, until that client's secret lapses
// (GuestClient.ts: 60 to 90 days); then the customer connects again, under the newest.

const Tokens = Schema.Struct({ access_token: Schema.String, refresh_token: Schema.String, expires_in: Schema.Number })
type Tokens = typeof Tokens.Type
/** Who started connecting, under which client, and their PKCE verifier, sealed into the OAuth `state`, so no table holds them. */
interface State {
  readonly account: string
  readonly client: string
  readonly verifier: string
  readonly until: number
}
const STATE = "bitrefill-state"
const STATE_TTL_MS = 10 * 60_000
/** An access token this close to its end is renewed first, so it never lapses on its way to Bitrefill. */
const EARLY_MS = 5 * 60_000

export class Connect extends Context.Service<Connect, {
  /** Customers can connect here: guest checkout, with our redirect URI registered at Bitrefill (BITREFILL_REDIRECT_URI). */
  readonly offered: boolean
  /** Where the customer logs in to Bitrefill. */
  url(accountId: string): Effect.Effect<string, PurchaseInvalid>
  /**
   * Bitrefill sends the browser back with these. Checks the state and that the reply is Bitrefill's, then sends the
   * browser to the Settings page with the code, which finishes there in the customer's own session (`finish`).
   */
  callback(query: URLSearchParams): Effect.Effect<string>
  /**
   * Exchanges the code and saves the connection, only for the account that started connecting: a login started
   * from another Luckout account (someone else's link) is refused, so nobody can attach their Bitrefill login to ours.
   */
  finish(accountId: string, code: string, state: string): Effect.Effect<void, PurchaseInvalid>
  connected(accountId: string): Effect.Effect<boolean>
  /**
   * An access token for the customer's own account, renewed first if it's about to end (or `renew`, after a 401);
   * undefined if they have no connection, or it just lapsed (Bitrefill refused the refresh, so it's deleted).
   */
  token(accountId: string, renew?: boolean): Effect.Effect<string | undefined, BitrefillUnavailable>
  /** Revokes the login at Bitrefill and forgets it. */
  disconnect(accountId: string): Effect.Effect<void>
}>()("luckout/Connect") {
  static readonly layer = Layer.effect(
    Connect,
    Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient
      const bitrefill = yield* Bitrefill
      const clients = yield* GuestClient
      const key = yield* SealKey
      const restUrl = yield* Config.String("BITREFILL_API_URL").pipe(Config.withDefault("https://api.bitrefill.com/v2"))
      const redirectUri = yield* Config.option(Config.String("BITREFILL_REDIRECT_URI"))
      const webOrigin = yield* Config.String("WEB_ORIGIN").pipe(Config.withDefault("http://localhost:3000"))
      const offered = bitrefill.guest && Option.isSome(redirectUri) && Option.isSome(key)
      const issuer = new URL("/oauth/mcp", restUrl).href
      const http = (yield* HttpClient.HttpClient).pipe(HttpClient.timeout("15 seconds"))

      const seal = (aad: string, data: unknown) => sealWith(Option.getOrThrow(key), aad, data)
      const unseal = <A>(aad: string, sealed: string) => unsealWith(Option.getOrThrow(key), aad, sealed) as A

      /**
       * Bitrefill's token endpoint, as `client`. "invalid_grant": that code or refresh token is spent, expired or revoked,
       * or Bitrefill no longer takes the client (invalid_client): either way that login is over.
       */
      const grant = (client: Client, params: Record<string, string>) =>
        HttpClientRequest.post(new URL("/oauth/mcp/token", restUrl).href).pipe(
          HttpClientRequest.bodyUrlParams({
            ...params,
            client_id: client.id,
            client_secret: client.secret,
            resource: MCP_RESOURCE
          }),
          http.execute,
          Effect.flatMap((r): Effect.Effect<Tokens | "invalid_grant", unknown> =>
            r.status === 200
              // Never the reply itself in an error: it holds the tokens.
              ? Effect.mapError(
                Effect.flatMap(r.json, Schema.decodeUnknownEffect(Tokens)),
                () => "an unreadable token reply"
              )
              : Effect.flatMap(
                Effect.orElseSucceed(r.json, () => undefined),
                (body) =>
                  ["invalid_grant", "invalid_client"].includes(String((body as { error?: unknown } | undefined)?.error))
                    ? Effect.succeed("invalid_grant" as const)
                    : Effect.fail(`HTTP ${r.status}`)
              )
          ),
          Effect.mapError((e) => new BitrefillUnavailable({ message: `Bitrefill login failed: ${e}` }))
        )

      // The tokens are sealed together, bound to their account, beside the client they were issued to.
      const save = (accountId: string, client: Client, t: Tokens) =>
        sql`INSERT INTO bitrefill_connections (account_id, tokens, access_expires_at, client_id)
            VALUES (${accountId}, ${
              seal(`bitrefill:${accountId}`, { access: t.access_token, refresh: t.refresh_token })
            },
                    ${new Date(Date.now() + t.expires_in * 1000).toISOString()}, ${client.id})
            ON CONFLICT (account_id) DO UPDATE SET tokens = EXCLUDED.tokens, access_expires_at = EXCLUDED.access_expires_at, client_id = EXCLUDED.client_id,
              refreshed_at = now()`.pipe(Effect.orDie)
      /** The account's Connection, and its client while we still keep it (none once that client's secret has lapsed). */
      const load = (accountId: string) =>
        sql<{ tokens: string; access_expires_at: Date | string; client_id: string | null }>`
          SELECT tokens, access_expires_at, client_id FROM bitrefill_connections WHERE account_id = ${accountId}`.pipe(
          Effect.orDie,
          Effect.map(([r]) =>
            r && {
              ...unseal<{ access: string; refresh: string }>(`bitrefill:${accountId}`, r.tokens),
              expiresAt: new Date(r.access_expires_at).getTime(),
              client: clients.byId(r.client_id ?? "")
            }
          )
        )
      const lapse = (accountId: string, why: string) =>
        Effect.andThen(
          sql`DELETE FROM bitrefill_connections WHERE account_id = ${accountId}`.pipe(Effect.orDie),
          Effect.logWarning(`${accountId}'s Bitrefill login lapsed (${why}); they need to connect again`)
        )

      // A refresh token works once, so one account's renewals (and connecting, disconnecting) take turns.
      // ponytail: locks in memory, one server process (ADR-0006); a row lock if it ever scales out.
      const locks = new Map<string, Semaphore.Semaphore>()
      const locked = <A, E>(accountId: string, self: Effect.Effect<A, E>) => {
        const lock = locks.get(accountId) ?? Semaphore.makeUnsafe(1)
        locks.set(accountId, lock)
        return lock.withPermits(1)(self)
      }

      const token = (accountId: string, renew = false) =>
        !offered ? Effect.succeed(undefined) : locked(
          accountId,
          Effect.gen(function*() {
            const t = yield* load(accountId)
            if (!t) return undefined
            // Never refreshed with another client: Bitrefill would refuse it anyway.
            if (!t.client) {
              return yield* Effect.as(lapse(accountId, "the client it was made under has expired"), undefined)
            }
            if (!renew && t.expiresAt - EARLY_MS > Date.now()) return t.access
            const next = yield* grant(t.client, { grant_type: "refresh_token", refresh_token: t.refresh })
            if (next === "invalid_grant") {
              return yield* Effect.as(lapse(accountId, "Bitrefill refused its refresh"), undefined)
            }
            // The old refresh token is spent: the new one is saved before anything uses it.
            yield* save(accountId, t.client, next)
            return next.access_token
          })
        )

      const url = (accountId: string) =>
        Effect.suspend(() => {
          const client = clients.newest()
          if (!offered || Option.isNone(redirectUri) || !client) {
            return Effect.fail(new PurchaseInvalid({ message: "Connecting a Bitrefill account isn't available here." }))
          }
          const verifier = randomBytes(32).toString("base64url")
          // The client goes in the state, so a renewal while the customer logs in doesn't break the exchange.
          const state: State = { account: accountId, client: client.id, verifier, until: Date.now() + STATE_TTL_MS }
          const u = new URL("/oauth/mcp/authorize", restUrl)
          u.search = new URLSearchParams({
            response_type: "code",
            client_id: client.id,
            redirect_uri: redirectUri.value,
            scope: "mcp",
            resource: MCP_RESOURCE,
            // URL-safe, so no "+" comes back as a space (unsealing reads either alphabet).
            state: Buffer.from(seal(STATE, state), "base64").toString("base64url"),
            code_challenge: createHash("sha256").update(verifier).digest("base64url"),
            code_challenge_method: "S256"
          }).toString()
          return Effect.succeed(u.href)
        })

      const openState = (sealed: string | null) => {
        try {
          const s = unseal<State>(STATE, sealed ?? "")
          return s.until > Date.now() ? s : undefined
        } catch {
          return undefined
        }
      }

      // Anyone can call this (it has no session), so it only checks the reply and hands the code to the Settings page.
      const callback = (q: URLSearchParams) =>
        Effect.suspend(() => {
          const failed = (why: string) =>
            Effect.as(Effect.logWarning(`Bitrefill connect failed: ${why}`), `${webOrigin}/settings?bitrefill=failed`)
          if (!offered) return failed("not offered here")
          const state = q.get("state")
          const s = openState(state)
          if (!s) return failed("state missing, altered or expired")
          if (q.get("iss") !== issuer) return failed(`${s.account}: the reply isn't from Bitrefill`)
          const code = q.get("code")
          // Declined at Bitrefill (access_denied) or anything else without a code.
          if (!code) return failed(`${s.account}: ${(q.get("error") ?? "no code").slice(0, 60)}`)
          return Effect.succeed(
            `${webOrigin}/settings?${new URLSearchParams({ bitrefill: "finish", code, state: state! })}`
          )
        })

      const finish = (accountId: string, code: string, state: string) =>
        Effect.gen(function*() {
          if (!offered || Option.isNone(redirectUri)) {
            return yield* new PurchaseInvalid({ message: "Connecting a Bitrefill account isn't available here." })
          }
          const s = openState(state)
          if (!s) return yield* new PurchaseInvalid({ message: "That Bitrefill login took too long. Connect again." })
          // OAuth login CSRF: a code from someone else's link must not attach their Bitrefill login to this account.
          if (s.account !== accountId) {
            yield* Effect.logWarning(`Bitrefill connect refused: started by ${s.account}, finished by ${accountId}`)
            return yield* new PurchaseInvalid({
              message: "This Bitrefill login was started from another Luckout account. Connect again from here."
            })
          }
          const client = clients.byId(s.client)
          if (!client) {
            return yield* new PurchaseInvalid({ message: "That Bitrefill login took too long. Connect again." })
          }
          const t = yield* grant(client, {
            grant_type: "authorization_code",
            code,
            redirect_uri: redirectUri.value,
            code_verifier: s.verifier
          }).pipe(
            Effect.mapError(() =>
              new PurchaseInvalid({ message: "Bitrefill didn't answer. Try connecting again in a moment." })
            )
          )
          if (t === "invalid_grant") {
            return yield* new PurchaseInvalid({ message: "Bitrefill didn't accept that login. Connect again." })
          }
          yield* locked(accountId, save(accountId, client, t))
          yield* Effect.log(`${accountId} connected their Bitrefill account`)
        })

      // One whose client has lapsed isn't: the app asks the customer to connect again, and buys as a guest meanwhile.
      const connected = (accountId: string) =>
        !offered ?
          Effect.succeed(false) :
          sql<{ client_id: string | null }>`SELECT client_id FROM bitrefill_connections WHERE account_id = ${accountId}`
            .pipe(
              Effect.orDie,
              Effect.map(([r]) => !!r && clients.byId(r.client_id ?? "") !== undefined)
            )

      const disconnect = (accountId: string) =>
        locked(
          accountId,
          Effect.gen(function*() {
            const t = yield* load(accountId)
            if (!t) return
            // Revoking the refresh token ends its access tokens too. If Bitrefill doesn't answer, the login is
            // still forgotten here, and its refresh token lapses unused within 7 days. One whose client lapsed is over already.
            if (t.client) {
              yield* HttpClientRequest.post(new URL("/oauth/mcp/revoke", restUrl).href).pipe(
                HttpClientRequest.bodyUrlParams({
                  token: t.refresh,
                  token_type_hint: "refresh_token",
                  client_id: t.client.id,
                  client_secret: t.client.secret
                }),
                http.execute,
                Effect.flatMap((r) => r.status === 200 ? Effect.void : Effect.fail(`HTTP ${r.status}`)),
                Effect.catch((e) => Effect.logWarning(`revoking ${accountId}'s Bitrefill login failed: ${e}`))
              )
            }
            yield* sql`DELETE FROM bitrefill_connections WHERE account_id = ${accountId}`.pipe(Effect.orDie)
          })
        )

      // Daily: a connection unused for 5 days is renewed, so an idle customer's refresh token (7 days) never lapses, and one
      // whose client has lapsed is forgotten.
      const sweep = sql<
        { account_id: string }
      >`SELECT account_id FROM bitrefill_connections WHERE refreshed_at < now() - interval '5 days'`.pipe(
        Effect.orDie,
        Effect.flatMap((rows) =>
          Effect.forEach(
            rows,
            (r) =>
              token(r.account_id, true).pipe(
                Effect.catch((e) => Effect.logWarning(`renewing ${r.account_id}'s Bitrefill login: ${e.message}`))
              ),
            {
              discard: true
            }
          )
        ),
        Effect.catchCause((cause) => Effect.logError("renewing Bitrefill logins failed", cause))
      )
      if (offered) yield* sweep.pipe(Effect.repeat(Schedule.spaced("1 day")), Effect.forkScoped)

      return Connect.of({ offered, url, callback, finish, connected, token, disconnect })
    })
  ).pipe(Layer.provide(FetchHttpClient.layer))
}
