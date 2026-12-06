import { Effect, Layer } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { Alerts } from "./Alerts.ts"

/**
 * Where browsers report what the site's Content Security Policy blocked (apps/web/lib/csp.ts). Each violation is
 * logged; the admins hear of each new kind once a day. One of ours (a host the site needs) belongs in lib/csp.ts;
 * one that isn't may be someone trying to run code on the site (deploy/RUNBOOK.md, "A CSP report").
 */

/** One violation, read from either format browsers send. */
export type Violation = {
  /** The directive that blocked it, e.g. script-src-elem. */
  readonly directive: string
  /** What was blocked: an origin, or a keyword such as inline, eval, data. */
  readonly blocked: string
  /** The page's path, without its query (a query can hold what only the customer should see). */
  readonly page: string
  /** Where the blocked thing came from, as an origin or keyword. */
  readonly source: string
}

const text = (v: unknown) => (typeof v === "string" ? v : "")

/** An origin for a URL, the keyword itself for anything else ("inline", "eval", "data", "blob"); never a path or query. */
const where = (v: string) => {
  const url = URL.parse(v)
  return url && (url.protocol === "https:" || url.protocol === "http:" || url.protocol === "wss:")
    ? url.origin
    : v.split(":")[0]!.slice(0, 40)
}

const pathOf = (v: string) => URL.parse(v)?.pathname ?? ""

const read = (r: Record<string, unknown>): Violation => ({
  directive: text(r["effective-directive"] ?? r.effectiveDirective ?? r["violated-directive"]).split(" ")[0]!.slice(
    0,
    40
  ),
  blocked: where(text(r["blocked-uri"] ?? r.blockedURL)),
  page: pathOf(text(r["document-uri"] ?? r.documentURL)).slice(0, 200),
  source: where(text(r["source-file"] ?? r.sourceFile))
})

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null

/** report-uri's `{"csp-report": {...}}`, or the Reporting API's `[{type: "csp-violation", body: {...}}, ...]`. */
export const violations = (body: unknown): ReadonlyArray<Violation> => {
  if (Array.isArray(body)) {
    return body.filter((r) => isRecord(r) && r.type === "csp-violation" && isRecord(r.body)).map((r) =>
      read(r.body as Record<string, unknown>)
    )
  }
  return isRecord(body) && isRecord(body["csp-report"]) ? [read(body["csp-report"])] : []
}

/** Browser extensions inject their own scripts and styles into every page: not ours to fix, and no attack on us. */
const EXTENSION = /^(chrome-extension|moz-extension|safari-extension|safari-web-extension|webkit-masked-url)$/

export const ours = (v: Violation) => v.directive !== "" && !EXTENSION.test(v.blocked) && !EXTENSION.test(v.source)

/** How a violation is told apart from others, for the once-a-day alert. */
export const kindOf = (v: Violation) => `${v.directive} ${v.blocked || "(nothing named)"}`

const DAY_MS = 86_400_000
/** Past this many kinds in a day, a flood of made-up reports: nothing more is remembered or sent until it ages out. */
const MAX_KINDS = 200

export const CspReportsRoute = Layer.unwrap(Effect.gen(function*() {
  const alerts = yield* Alerts
  const told = new Map<string, number>()
  return HttpRouter.add(
    "POST",
    "/csp-report",
    Effect.gen(function*() {
      const req = yield* HttpServerRequest.HttpServerRequest
      const body = yield* req.text.pipe(Effect.map((t) => JSON.parse(t) as unknown))
      const now = Date.now()
      for (const [kind, at] of told) if (now - at > DAY_MS) told.delete(kind)
      for (const v of violations(body).filter(ours).slice(0, 20)) {
        yield* Effect.logWarning(
          `csp: ${v.directive} blocked ${v.blocked || "?"} on ${v.page} (from ${v.source || "?"})`
        )
        const kind = kindOf(v)
        if (told.has(kind) || told.size >= MAX_KINDS) continue
        told.set(kind, now)
        yield* alerts.admin({
          kind: "security",
          title: "The site blocked something",
          text: `The site's security policy stopped ${v.blocked || "something"} from loading on ${
            v.page || "a page"
          }. Either the site needs it, or someone is trying to run their code on the site.`,
          todo: `If the site needs it, add it to apps/web/lib/csp.ts. If not, see deploy/RUNBOOK.md, "A CSP report".`,
          details: [["Rule", v.directive], ...(v.source ? [["From", v.source] as const] : [])]
        })
      }
      return HttpServerResponse.empty({ status: 204 })
    }).pipe(Effect.catch(() => Effect.succeed(HttpServerResponse.empty({ status: 204 }))))
  )
}))
