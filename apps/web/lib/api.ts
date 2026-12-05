import { Api } from "@luckout/api"
import { Cause, Data, type Duration, Effect, Layer, ManagedRuntime } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { HttpApiClient } from "effect/http-api"
import { AsyncResult, Atom, AtomHttpApi, Reactivity } from "effect/reactivity"

export const apiUrl = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8787"

/**
 * How we reach the server: fetch, carrying the session cookie, which the server set as HttpOnly (the page can send it
 * but never read it). No trace headers (traceparent, b3): they made every new address cost the browser a CORS
 * preflight first, a whole extra round trip, and nothing here collects traces.
 */
const Http = FetchHttpClient.layer.pipe(
  Layer.provide(Layer.mergeAll(
    Layer.succeed(FetchHttpClient.RequestInit, { credentials: "include" }),
    Layer.succeed(HttpClient.TracerPropagationEnabled, false)
  ))
)

// One memo map for the atoms' runtime and `runtime` below, so both share one Reactivity: a write made with `mutate`
// re-reads every atom that declared the same key.
const memoMap = Layer.makeMemoMapUnsafe()

/**
 * Our API, typed from the shared definition (packages/api). Reads are atoms (lib/queries.ts):
 * `Luckout.query("catalog", "voucher", { params: { id } })` is an AsyncResult whose error is what that endpoint
 * declares. A call that never reached the server, or answered something that isn't the API, is a defect there.
 */
export class Luckout extends AtomHttpApi.Service<Luckout>()("Luckout", {
  api: Api,
  baseUrl: apiUrl,
  httpClient: Http,
  runtime: Atom.context({ memoMap })
}) {}

type Client = Luckout["Service"]

const runtime = ManagedRuntime.make(
  Layer.mergeAll(
    Layer.effect(Luckout, HttpApiClient.make(Api, { baseUrl: apiUrl })).pipe(Layer.provide(Http)),
    Reactivity.layer
  ),
  { memoMap }
)

/** Fired when the server rejects the session; the session provider signs the customer out. */
export const UNAUTHORIZED = "luckout:unauthorized"

export class TimedOut extends Data.TaggedError("TimedOut") {
  override readonly message = "The server is taking longer than usual."
}

/**
 * One typed server call as an Effect: `request((c) => c.catalog.search({ query: { q } }))`. It times out as TimedOut
 * after 30 seconds unless told otherwise, and with `endSession` (a call made signed in) the server refusing the
 * session ends it here too (lib/session.tsx). It fails with the endpoint's own error (by `_tag`), TimedOut, or the
 * transport's.
 */
export const request = <A, E>(
  f: (c: Client) => Effect.Effect<A, E>,
  o: { readonly timeout?: Duration.Input; readonly endSession?: boolean } = {}
) =>
  Luckout.use(f).pipe(
    Effect.timeoutOrElse({ duration: o.timeout ?? "30 seconds", orElse: () => Effect.fail(new TimedOut()) }),
    Effect.tapError((e) =>
      Effect.sync(() => {
        if (o.endSession && (e as { _tag?: string })._tag === "Unauthorized") {
          window.dispatchEvent(new Event(UNAUTHORIZED))
        }
      })
    )
  )

/** Runs an Effect on our API's runtime (what a tap starts): resolves its Exit, so the error stays typed. */
export const run = <A, E>(effect: Effect.Effect<A, E, Luckout | Reactivity.Reactivity>) =>
  runtime.runPromiseExit(effect)

/**
 * `request` as a promise, for server-rendered pages and simple taps. `token` is the session's name (useSession), given
 * for calls made signed in. The promise rejects with the endpoint's own error (by `_tag`), TimedOut, or the transport's.
 */
export const api = <A, E>(f: (c: Client) => Effect.Effect<A, E>, token?: string, timeout?: Duration.Input) =>
  runtime.runPromise(request(f, { endSession: !!token, ...(timeout === undefined ? {} : { timeout }) }))

/** Afterwards, whether it worked or not, every atom that declared one of `keys` (lib/queries.ts) is read again. */
export const settled = (keys: Reactivity.KeysInput) => <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.ensuring(effect, Reactivity.invalidate(keys))

/**
 * `api` for a call that changes something: once it's done, whether it worked or not, every atom that declared one of
 * `keys` (lib/queries.ts) is read again. `{ purchases: [] }` re-reads everything under "purchases".
 */
export const mutate = <A, E>(
  keys: Reactivity.KeysInput,
  f: (c: Client) => Effect.Effect<A, E>,
  token?: string,
  timeout?: Duration.Input
) =>
  runtime.runPromise(
    request(f, { endSession: !!token, ...(timeout === undefined ? {} : { timeout }) }).pipe(settled(keys))
  )

/** Reads again every atom that declared one of `keys`, as after a change made elsewhere (a signed transaction). */
export const invalidate = (keys: Reactivity.KeysInput) => runtime.runPromise(Reactivity.invalidate(keys))

/** What failed in an atom's result, its endpoint's error or a defect, for `errorMessage`; undefined unless it failed. */
export const failure = <A, E>(r: AsyncResult.AsyncResult<A, E>): unknown =>
  r._tag === "Failure" ? Cause.squash(r.cause) : undefined

// Wallets say "User closed the window…", "User rejected…" and so on when the customer backs out.
const BACKED_OUT =
  /user (closed|rejected|denied|cancel)|rejected by (the )?user|cancell?ed by (the )?user|closed the window/i

/** The customer closed or declined the wallet prompt: nothing was signed, and it isn't an error. */
export const cancelled = (e: unknown) => BACKED_OUT.test(String((e as { message?: string })?.message ?? e))

/**
 * The server says the thing asked for doesn't exist (a card id Bitrefill doesn't sell): a missing page, not an outage
 * to try again. Only the API's declared NotFound means that.
 */
export const isNotFound = (e: unknown) => (e as { _tag?: string } | null)?._tag === "NotFound"

/** The server's own message for a failed call, when it sent one. */
export const errorMessage = (e: unknown) => {
  const tag = (e as { _tag?: string })?._tag
  if (tag === "Unauthorized") return "Your session ended. Sign in again."
  if (cancelled(e)) return "Cancelled in your wallet. Nothing happened."
  if (e instanceof TypeError || /transport error/i.test(String((e as { message?: string })?.message))) {
    return "Can't reach Luckout. Check your connection."
  }
  return (e as { message?: string })?.message ?? String(e)
}
