"use client"

import { TONE, Toggle } from "@/components/admin/shared"
import { Button } from "@/components/ui/button"
import { Sheet } from "@/components/ui/sheet"
import { errorMessage, failure, mutate } from "@/lib/api"
import { dataOf, orIdle, readFamily } from "@/lib/queries"
import { useSession } from "@/lib/session"
import { type AdminLookups, LookupSettings } from "@luckout/api"
import { useAtomValue } from "@effect/atom-react"
import { Result, Schema } from "effect"
import { KeyRound } from "lucide-react"
import { useEffect, useState } from "react"
import { toast } from "sonner"

// How the server looks up Bitrefill's prices (apps/server/src/Lookups.ts): each visitor on a guest login of their own,
// and behind it the shared allowance on our API key. Every number is the admins' to change, in force at once.

const lookups = readFamily((_token: string) => (c) => c.admin.lookups(), { every: () => 15_000, keys: { admin: [] } })

type Numbers = Omit<LookupSettings, "enabled" | "shared">
type Shared = LookupSettings["shared"]

const OWN: ReadonlyArray<{ key: keyof Numbers; label: string }> = [
  { key: "perVisitor", label: "Lookups a minute, each visitor (their purchase may use up to 28)" },
  { key: "newPerIpMinute", label: "New logins per IP, a minute" },
  { key: "newPerIpHour", label: "New logins per IP, an hour" },
  { key: "newPerMinute", label: "New logins for everyone, a minute" },
  { key: "idleMinutes", label: "Drop a login unused for (minutes)" },
  { key: "maxKept", label: "Most logins kept" },
  { key: "pauseMinutes", label: "Pause new logins after 3 failures (minutes)" }
]
const SHARED: ReadonlyArray<{ key: keyof Shared; label: string }> = [
  { key: "purchase", label: "A purchase's lookups a minute" },
  { key: "browse", label: "Browsing's share of those" },
  { key: "firstView", label: "Of browsing's, kept for never-priced cards" },
  { key: "unlisted", label: "More for cards no listing knows" }
]

const LABELS: Record<string, string> = Object.fromEntries([
  ...OWN.map((f) => [f.key, f.label]),
  ...SHARED.map((f) => [`shared.${f.key}`, f.label])
])
/** The schema's first complaint, naming the field: "Most logins kept: between 100 and 100000". */
const explain = (message: string) => {
  const [first = "", at = ""] = message.split("\n")
  const label = LABELS[[...at.matchAll(/\["(\w+)"\]/g)].map((m) => m[1]).join(".")]
  if (!label || !first.startsWith("Expected ")) return first
  return `${label}: ${first === "Expected an integer" ? "a whole number" : first.replace(/^Expected (a value )?/, "")}`
}

const time = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })

export function LookupsCard() {
  const { token } = useSession()
  const q = useAtomValue(orIdle(token && lookups(token)))
  const l = dataOf(q)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  if (!l) {
    const error = failure(q)
    return error
      ? <p role="alert" className="card p-6 text-sm text-bad">{errorMessage(error)}</p>
      : <div className="skeleton h-56 rounded-[1.75rem]" />
  }

  const save = async (next: LookupSettings) => {
    setBusy(true)
    try {
      await mutate({ admin: [] }, (c) => c.admin.setLookups({ payload: next }), token)
      toast.success("Price lookups saved")
      return true
    } catch (e) {
      toast.error(errorMessage(e))
      return false
    } finally {
      setBusy(false)
    }
  }
  const { settings: s, stats } = l
  const state = !s.enabled
    ? { text: "Off: all shared", tone: TONE.muted }
    : stats.pausedUntil !== undefined
    ? { text: `New logins paused until ${time(stats.pausedUntil)}`, tone: TONE.warn }
    : { text: "On", tone: TONE.good }
  const figures = [
    ["Logins kept", stats.active],
    ["New logins", `${stats.newLastMinute} this minute · ${stats.newLastHour} this hour`],
    ["Lookups, last hour", `${stats.ownLastHour} own · ${stats.sharedLastHour} shared`],
    ["Failed logins, last hour", stats.failedLastHour]
  ] as const

  return (
    <div className="card flex flex-col gap-6 p-7">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="max-w-xl">
          <p className="flex items-center gap-2 font-semibold">
            <KeyRound size={18} className="text-muted" aria-hidden="true" />Visitors' own Bitrefill logins
            <span className={`pill ${state.tone}`}>{state.text}</span>
          </p>
          <p className="mt-1 text-sm text-muted">
            A card no one priced lately is looked up on the visitor's own login, so no one uses up anyone else's.
            Without one, the shared allowance answers.
          </p>
        </div>
        <Toggle
          on={s.enabled}
          busy={busy}
          label="Visitors' own logins"
          onChange={(v) => void save({ ...s, enabled: v })}
        />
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

      <div className="grid gap-6 border-t border-line pt-6 lg:grid-cols-2">
        <Settings title="Each visitor" rows={OWN.map((f) => [f.label, s[f.key]])} />
        <Settings title="Shared allowance (our API key)" rows={SHARED.map((f) => [f.label, s.shared[f.key]])} />
      </div>
      <Button size="sm" variant="soft" className="self-start" onClick={() => setOpen(true)}>Change the numbers</Button>
      <LookupsSheet open={open} onClose={() => setOpen(false)} l={l} onSave={save} />
    </div>
  )
}

function Settings({ title, rows }: { title: string; rows: ReadonlyArray<readonly [string, number]> }) {
  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm font-semibold">{title}</p>
      <dl className="flex flex-col gap-1.5 text-sm">
        {rows.map(([label, value]) => (
          <div key={label} className="flex justify-between gap-3">
            <dt className="text-muted">{label}</dt>
            <dd className="font-semibold tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  )
}

/** Every number at once, checked as the server checks them (LookupSettings) before Save is offered. */
function LookupsSheet({ open, onClose, l, onSave }: {
  open: boolean
  onClose: () => void
  l: AdminLookups
  onSave: (next: LookupSettings) => Promise<boolean>
}) {
  const [draft, setDraft] = useState<Record<string, string>>({})
  const fill = (s: LookupSettings) =>
    setDraft(Object.fromEntries([
      ...OWN.map((f) => [f.key, String(s[f.key])]),
      ...SHARED.map((f) => [`shared.${f.key}`, String(s.shared[f.key])])
    ]))
  useEffect(() => {
    if (open) fill(l.settings)
  }, [open]) // eslint-disable-line react-hooks/exhaustive-deps

  const num = (k: string) => (draft[k] ?? "").trim() === "" ? Number.NaN : Number(draft[k])
  const next = {
    enabled: l.settings.enabled,
    ...Object.fromEntries(OWN.map((f) => [f.key, num(f.key)])),
    shared: Object.fromEntries(SHARED.map((f) => [f.key, num(`shared.${f.key}`)]))
  }
  const checked = Schema.decodeUnknownResult(LookupSettings)(next)
  const problem = Result.isFailure(checked) ? explain(checked.failure.message) : undefined

  const field = (key: string, label: string) => (
    <label key={key} className="flex items-center justify-between gap-4">
      <span className="text-sm">{label}</span>
      <input
        className="field w-24! shrink-0 text-right tabular-nums"
        inputMode="numeric"
        value={draft[key] ?? ""}
        onChange={(e) => setDraft((d) => ({ ...d, [key]: e.target.value.replace(/\D/g, "") }))}
      />
    </label>
  )
  return (
    <Sheet
      open={open}
      onOpenChange={(v) => !v && onClose()}
      title="Price lookups"
      description="In force as soon as you save. Bitrefill allows 30 lookups a minute per login."
    >
      <div className="flex flex-col gap-6">
        <div className="flex flex-col gap-3">
          <p className="text-sm font-semibold">Each visitor</p>
          {OWN.map((f) => field(f.key, f.label))}
        </div>
        <div className="flex flex-col gap-3">
          <p className="text-sm font-semibold">Shared allowance (our API key)</p>
          {SHARED.map((f) => field(`shared.${f.key}`, f.label))}
        </div>
        <div className="flex flex-col gap-2">
          {problem && <p role="alert" className="text-sm font-medium text-bad">{problem}</p>}
          <Button
            size="lg"
            disabled={!!problem}
            onClick={async () => Result.isSuccess(checked) && (await onSave(checked.success)) && onClose()}
          >
            Save
          </Button>
          <Button size="lg" variant="ghost" onClick={() => fill(l.defaults)}>Back to the defaults</Button>
        </div>
      </div>
    </Sheet>
  )
}
