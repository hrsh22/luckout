import { ByteSize, Effect, Layer } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { randomBytes } from "node:crypto"
import { CurrentVisitor, type Visitor } from "./Lookups.ts"
import { rateLimit, requestBucket } from "./RateLimit.ts"

// What every request passes through before a route sees it, whichever route that is. main.ts serves the
// routes behind it, and Edge.test.ts serves the same thing on a real HTTP server.

/**
 * The most a request body may be. The biggest thing a customer sends is a signed delegate or a signed
 * intent, under 9 kB as JSON; nothing is uploaded. Without a limit a body is read into memory whole,
 * whoever sent it, and a few large ones at once would restart the one process, purchases in progress
 * with it.
 */
export const MAX_BODY = ByteSize.kibibytes(64)

/**
 * The cookie that tells a browser's price lookups apart (Lookups.ts): a random id, nothing else; the login it names
 * stays on the server. `__Host-`: a browser takes it only Secure, for path /, and with no Domain, so it goes back only
 * to the API host that set it. Staging's API never sees production's cookie, nor production's staging's, and an id
 * from elsewhere would only name nothing here: each server keeps its own logins in its own memory.
 */
export const VISITOR_COOKIE = "__Host-luckout_visitor"
/** 16 random bytes, base64url. */
const VISITOR_ID = /^[\w-]{22}$/
const VISITOR_COOKIE_OPTIONS = { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: "30 days" } as const

/**
 * Names the request's visitor for its price lookups. A browser on our own pages (its calls name our Origin) is its
 * cookie, given with the first answer it gets, whatever was asked: every page asks for the shop's status as it loads,
 * so the cookie is there before a price is looked up, and two people on one IP (a mobile network, an office) never
 * share a login. A script or an agent on /mcp keeps no cookie, so it's one visitor per IP rather than a new one, and a
 * new login, every call. New logins stay capped per IP either way (Lookups.ts).
 */
const visitor = (allowedOrigins: ReadonlyArray<string>) =>
  HttpRouter.middleware((app) =>
    Effect.gen(function*() {
      const req = yield* HttpServerRequest.HttpServerRequest
      const ip = requestBucket(req)
      const id = req.cookies[VISITOR_COOKIE]
      const as = (v: Visitor) => Effect.provideService(app, CurrentVisitor, v)
      if (id !== undefined && VISITOR_ID.test(id)) return yield* as({ key: `browser:${id}`, ip })
      if (req.headers.origin === undefined || !allowedOrigins.includes(req.headers.origin)) {
        return yield* as({ key: `ip:${ip}`, ip })
      }
      const fresh = randomBytes(16).toString("base64url")
      return HttpServerResponse.setCookieUnsafe(
        yield* as({ key: `browser:${fresh}`, ip }),
        VISITOR_COOKIE,
        fresh,
        VISITOR_COOKIE_OPTIONS
      )
    }), { global: true })

export const edge = (allowedOrigins: ReadonlyArray<string>) =>
  Layer.mergeAll(
    // Answers carry session tokens, gift card codes and balances: no browser or proxy may keep one. Listed
    // first so it wraps the others and also marks their own answers (a 429).
    HttpRouter.middleware((app) => Effect.map(app, HttpServerResponse.setHeader("cache-control", "no-store")), {
      global: true
    }),
    // Our pages send the session cookie with their calls (credentials), so only our own origins may read answers. A
    // browser keeps a preflight's answer for 2 hours (Chrome's most; 5 seconds unsaid), not an extra trip per JSON POST.
    HttpRouter.cors({ allowedOrigins, credentials: true, maxAge: 7200 }),
    // SameSite=Lax keeps the session cookie off other sites' requests, but our sibling sites (testnet., staging.)
    // count as the same site: a call that changes something must come from one of our own pages, or from no
    // page at all (a script), never from a page elsewhere.
    HttpRouter.middleware((app) =>
      Effect.flatMap(HttpServerRequest.HttpServerRequest, (r) => {
        const origin = r.headers.origin
        return r.method === "GET" || r.method === "HEAD" || r.method === "OPTIONS" || origin === undefined ||
            allowedOrigins.includes(origin)
          ? app
          : Effect.succeed(
            HttpServerResponse.jsonUnsafe(
              { _tag: "Forbidden", message: "Use Luckout from its own site." },
              { status: 403 }
            )
          )
      }), { global: true }),
    HttpRouter.middleware(rateLimit, { global: true }),
    // Inside the rate limit, so it reads the client's address as nginx gave it.
    visitor(allowedOrigins),
    // Read past the limit and the read fails: the API answers 413, and /mcp its own parse error.
    HttpRouter.middleware(Effect.provideService(HttpServerRequest.MaxBodySize, MAX_BODY), { global: true })
  )
