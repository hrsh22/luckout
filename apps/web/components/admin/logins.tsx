"use client"

import { TONE, Toggle } from "@/components/admin/shared"
import { Button } from "@/components/ui/button"
import { Sheet } from "@/components/ui/sheet"
import { errorMessage, failure, mutate } from "@/lib/api"
import { dataOf, orIdle, readFamily } from "@/lib/queries"
import { useSession } from "@/lib/session"
import { type LoginStats, LookupSettings, OrderLoginSettings } from "@luckout/api"
import { useAtomValue } from "@effect/atom-react"
import { Result, Schema } from "effect"
import { ChevronRight, KeyRound, Truck } from "lucide-react"
import { type ReactNode, useEffect, useState } from "react"
import { toast } from "sonner"

// The server's Bitrefill guest logins (apps/server/src/LoginPool.ts): visitors' own for price lookups (Lookups.ts), and
// customers' own for orders and delivery checks (OrderLogins.ts), each with the shared one behind it. Every number is
// the admins' to change, in force at once.

const lookups = readFamily((_token: string) => (c) => c.admin.lookups(), { every: () => 15_000, keys: { admin: [] } })
const orderLogins = readFamily((_token: string) => (c) => c.admin.orderLogins(), {
  every: () => 15_000,
  keys: { admin: [] }
})

/** A setting by its path: "perVisitor", or "shared.browse". */
type Field = { readonly key: string; readonly label: string }
type Group = { readonly title: string; readonly fields: ReadonlyArray<Field> }
type Settings = { readonly enabled: boolean }

const at = (s: object, key: string): unknown =>
  key.split(".").reduce<unknown>((v, k) => (v as Record<string, unknown> | undefined)?.[k], s)

/** The schema's first complaint, naming the field: "Most logins kept: between 100 and 100000". */
const explain = (message: string, labels: Record<string, string>) => {
  const [first = "", where = ""] = message.split("\n")
  const label = labels[[...where.matchAll(/\["(\w+)"\]/g)].map((m) => m[1]).join(".")]
  if (!label || !first.startsWith("Expected ")) return first
  return `${label}: ${first === "Expected an integer" ? "a whole number" : first.replace(/^Expected (a value )?/, "")}`
}

const time = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })

interface Pool<S extends Settings> {
  readonly icon: ReactNode
  readonly title: string
  readonly blurb: string
  /** What "off" means, on the pill: "Off: all shared". */
  readonly off: string
  /** What a call is called in the figures: "Lookups", "Calls". */
  readonly calls: string
  readonly groups: ReadonlyArray<Group>
  readonly check: (u: unknown) => Result.Result<S, { readonly message: string }>
  readonly saved: string
}

function LoginsCard<S extends Settings>({ pool, view, onSave }: {
  pool: Pool<S>
  view: { readonly settings: S; readonly defaults: S; readonly stats: LoginStats } | undefined
  onSave: (next: S) => Promise<unknown>
}) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  if (!view) return <div className="skeleton h-56 rounded-[1.75rem]" />

  const save = async (next: S) => {
    setBusy(true)
    try {
      await onSave(next)
      toast.success(pool.saved)
      return true
    } catch (e) {
      toast.error(errorMessage(e))
      return false
    } finally {
      setBusy(false)
    }
  }
  const { settings: s, stats } = view
  const state = !s.enabled
    ? { text: pool.off, tone: TONE.muted }
    : stats.pausedUntil !== undefined
    ? { text: `New logins paused until ${time(stats.pausedUntil)}`, tone: TONE.warn }
    : { text: "On", tone: TONE.good }
  const figures = [
    ["Logins kept", stats.active],
    ["New logins", `${stats.newLastMinute} this minute · ${stats.newLastHour} this hour`],
    [`${pool.calls}, last hour`, `${stats.ownLastHour} own · ${stats.sharedLastHour} shared`],
    ["Failed logins, last hour", stats.failedLastHour]
  ] as const

  return (
    <div className="card flex flex-col gap-6 p-7">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="max-w-xl">
          <p className="flex items-center gap-2 font-semibold">
            {pool.icon}
            {pool.title}
            <span className={`pill ${state.tone}`}>{state.text}</span>
          </p>
          <p className="mt-1 text-sm text-muted">{pool.blurb}</p>
        </div>
        <Toggle on={s.enabled} busy={busy} label={pool.title} onChange={(v) => void save({ ...s, enabled: v })} />
      </div>

      <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {figures.map(([label, value]) => (
          <div key={label}>
            <dt className="text-sm text-muted">{label}</dt>
            <dd
              className={`font-semibold ${label.startsWith("Failed") && stats.failedLastHour > 0 ? "text-warn" : ""}`}
            >
              {value}
            </dd>
          </div>
        ))}
      </dl>

      <details className="group border-t border-line pt-5">
        <summary className="flex list-none items-center gap-2 text-sm font-semibold [&::-webkit-details-marker]:hidden">
          <ChevronRight size={16} className="text-muted transition-transform group-open:rotate-90" aria-hidden="true" />
          The numbers
        </summary>
        <div className="mt-4 grid gap-6 lg:grid-cols-2">
          {pool.groups.map((g) => (
            <div key={g.title} className="flex flex-col gap-2">
              <p className="text-sm font-semibold">{g.title}</p>
              <dl className="flex flex-col gap-1.5 text-sm">
                {g.fields.map((f) => (
                  <div key={f.key} className="flex justify-between gap-3">
                    <dt className="text-muted">{f.label}</dt>
                    <dd className="font-semibold tabular-nums">{String(at(s, f.key))}</dd>
                  </div>
                ))}
              </dl>
            </div>
          ))}
        </div>
      </details>
      <Button size="sm" variant="soft" className="self-start" onClick={() => setOpen(true)}>Change the numbers</Button>
      <LoginsSheet pool={pool} open={open} onClose={() => setOpen(false)} view={view} onSave={save} />
    </div>
  )
}

/** Every number at once, checked as the server checks them before Save is offered. */
function LoginsSheet<S extends Settings>({ pool, open, onClose, view, onSave }: {
  pool: Pool<S>
  open: boolean
  onClose: () => void
  view: { readonly settings: S; readonly defaults: S }
  onSave: (next: S) => Promise<boolean>
}) {
  const fields = pool.groups.flatMap((g) => g.fields)
  const [draft, setDraft] = useState<Record<string, string>>({})
  const fill = (s: S) => setDraft(Object.fromEntries(fields.map((f) => [f.key, String(at(s, f.key))])))
  useEffect(() => {
    if (open) fill(view.settings)
  }, [open]) // eslint-disable-line react-hooks/exhaustive-deps

  // The draft, as numbers, in the settings' shape ("shared.browse" under `shared`).
  const next: Record<string, unknown> = { enabled: view.settings.enabled }
  for (const f of fields) {
    const raw = (draft[f.key] ?? "").trim()
    const parts = f.key.split(".")
    let into = next
    for (const p of parts.slice(0, -1)) into = (into[p] ??= {}) as Record<string, unknown>
    into[parts.at(-1)!] = raw === "" ? Number.NaN : Number(raw)
  }
  const checked = pool.check(next)
  const labels = Object.fromEntries(fields.map((f) => [f.key, f.label]))
  const problem = Result.isFailure(checked) ? explain(checked.failure.message, labels) : undefined

  return (
    <Sheet
      open={open}
      onOpenChange={(v) => !v && onClose()}
      title={pool.title}
      description="In force as soon as you save. Bitrefill allows 30 calls a minute per login."
    >
      <div className="flex flex-col gap-6">
        {pool.groups.map((g) => (
          <div key={g.title} className="flex flex-col gap-3">
            <p className="text-sm font-semibold">{g.title}</p>
            {g.fields.map((f) => (
              <label key={f.key} className="flex items-center justify-between gap-4">
                <span className="text-sm">{f.label}</span>
                <input
                  className="field w-24! shrink-0 text-right tabular-nums"
                  inputMode="numeric"
                  value={draft[f.key] ?? ""}
                  onChange={(e) => setDraft((d) => ({ ...d, [f.key]: e.target.value.replace(/\D/g, "") }))}
                />
              </label>
            ))}
          </div>
        ))}
        <div className="flex flex-col gap-2">
          {problem && <p role="alert" className="text-sm font-medium text-bad">{problem}</p>}
          <Button
            size="lg"
            disabled={!!problem}
            onClick={async () => Result.isSuccess(checked) && (await onSave(checked.success)) && onClose()}
          >
            Save
          </Button>
          <Button size="lg" variant="ghost" onClick={() => fill(view.defaults)}>Back to the defaults</Button>
        </div>
      </div>
    </Sheet>
  )
}

const LOOKUPS: Pool<LookupSettings> = {
  icon: <KeyRound size={18} className="text-muted" aria-hidden="true" />,
  title: "Visitors' own logins for prices",
  blurb:
    "A card no one priced lately is looked up on the visitor's own login, so no one uses up anyone else's. Without one, the shared allowance answers.",
  off: "Off: all shared",
  calls: "Lookups",
  groups: [
    {
      title: "Each visitor",
      fields: [
        { key: "perVisitor", label: "Lookups a minute, each visitor (their purchase may use up to 28)" },
        { key: "newPerIpMinute", label: "New logins per IP, a minute" },
        { key: "newPerIpHour", label: "New logins per IP, an hour" },
        { key: "newPerMinute", label: "New logins for everyone, a minute" },
        { key: "idleMinutes", label: "Drop a login unused for (minutes)" },
        { key: "maxKept", label: "Most logins kept" },
        { key: "pauseMinutes", label: "Pause new logins after 3 failures (minutes)" }
      ]
    },
    {
      title: "Shared allowance (our API key)",
      fields: [
        { key: "shared.purchase", label: "A purchase's lookups a minute" },
        { key: "shared.browse", label: "Browsing's share of those" },
        { key: "shared.firstView", label: "Of browsing's, kept for never-priced cards" },
        { key: "shared.unlisted", label: "More for cards no listing knows" }
      ]
    }
  ],
  check: Schema.decodeUnknownResult(LookupSettings),
  saved: "Price lookups saved"
}

const ORDERS: Pool<OrderLoginSettings> = {
  icon: <Truck size={18} className="text-muted" aria-hidden="true" />,
  title: "Customers' own logins for orders",
  blurb:
    "Each customer's guest orders and delivery checks go on their own login, so no one's card waits behind anyone else's. Without one, the shared guest login takes them.",
  off: "Off: all shared",
  calls: "Calls",
  groups: [
    {
      title: "Each customer",
      fields: [
        { key: "perCustomer", label: "Calls a minute, each customer (a card on its way takes about 12)" },
        { key: "newPerCustomerHour", label: "New logins per customer, an hour" },
        { key: "newPerMinute", label: "New logins for everyone, a minute" },
        { key: "idleMinutes", label: "Drop a login unused for (minutes)" },
        { key: "maxKept", label: "Most logins kept" },
        { key: "pauseMinutes", label: "Pause new logins after 3 failures (minutes)" }
      ]
    },
    {
      title: "Shared guest login",
      fields: [{ key: "sharedPolls", label: "Delivery checks a minute, for everyone on it" }]
    }
  ],
  check: Schema.decodeUnknownResult(OrderLoginSettings),
  saved: "Order logins saved"
}

/** Both pools, or the first one's error. */
export function LoginsCards() {
  const { token } = useSession()
  const l = useAtomValue(orIdle(token && lookups(token)))
  const o = useAtomValue(orIdle(token && orderLogins(token)))
  const error = failure(l) ?? failure(o)
  if (error) return <p role="alert" className="card p-6 text-sm text-bad">{errorMessage(error)}</p>
  return (
    <>
      <LoginsCard
        pool={LOOKUPS}
        view={dataOf(l)}
        onSave={(payload) => mutate({ admin: [] }, (c) => c.admin.setLookups({ payload }), token)}
      />
      <LoginsCard
        pool={ORDERS}
        view={dataOf(o)}
        onSave={(payload) => mutate({ admin: [] }, (c) => c.admin.setOrderLogins({ payload }), token)}
      />
    </>
  )
}
