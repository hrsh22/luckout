"use client"

import { shortAccount } from "@/components/avatar"
import { errorMessage } from "@/lib/api"
import { explorerAccount } from "@/lib/chain"
import { Copy } from "lucide-react"
import { motion } from "motion/react"
import type { ReactNode } from "react"
import { toast } from "sonner"

export const ago = (iso: string) => {
  const min = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60_000))
  return min < 1
    ? "just now"
    : min < 60
    ? `${min} min ago`
    : min < 48 * 60
    ? `${Math.round(min / 60)} h ago`
    : `${Math.round(min / 1440)} days ago`
}

/** A filled share, 0 to 1. `mark`: a tick at that share, such as where a key's alert line sits. */
export function Bar({ value, tone, mark }: { value: number; tone: "good" | "warn" | "bad" | "ink"; mark?: number }) {
  const bg = tone === "good" ? "bg-good" : tone === "warn" ? "bg-warn" : tone === "bad" ? "bg-bad" : "bg-ink"
  return (
    <div className="relative">
      <div className="h-2 overflow-hidden rounded-full bg-soft">
        <motion.div
          className={`h-full rounded-full ${bg}`}
          initial={{ width: 0 }}
          animate={{ width: `${Math.max(2, Math.min(100, value * 100))}%` }}
          transition={{ duration: 0.6 }}
        />
      </div>
      {mark !== undefined && (
        <span
          className="absolute top-[-3px] h-3.5 w-0.5 rounded-full bg-ink/30"
          style={{ left: `${mark * 100}%` }}
          aria-hidden="true"
        />
      )}
    </div>
  )
}

export function Toggle(
  { on, onChange, label, busy }: {
    on: boolean
    onChange: (v: boolean) => void
    label: string
    busy?: boolean | undefined
  }
) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={busy}
      onClick={() => onChange(!on)}
      className={`relative h-8 w-14 shrink-0 rounded-full transition-colors duration-200 ${
        on ? "bg-good" : "bg-[#d6d3e2]"
      } disabled:opacity-60`}
    >
      <motion.span
        layout
        transition={{ type: "spring", stiffness: 600, damping: 35 }}
        className={`absolute top-1 size-6 rounded-full bg-white shadow ${on ? "right-1" : "left-1"}`}
      />
    </button>
  )
}

/** A refresh failed: what is on screen is what last loaded, and the next refresh tries again. */
export function LastFigures({ error, className = "" }: { error: unknown; className?: string }) {
  return (
    <p role="status" className={`text-sm text-warn ${className}`}>
      Refresh failed; showing the last figures. {errorMessage(error)}
    </p>
  )
}

export const TONE = {
  good: "bg-good-soft! text-good",
  warn: "bg-warn-soft! text-warn",
  bad: "bg-bad-soft! text-bad",
  muted: "bg-soft! text-muted",
  busy: "bg-lilac-soft! text-ink"
} as const

/** A purchase's step as the server names it, except a guest order paying Bitrefill from the Pay Wallet (ADR-0015). */
export const stepLabel = (step: string) => step === "pay" ? "Paying Bitrefill" : step

/** lamports → "0.0512" SOL */
export const sol = (lamports: string | number) =>
  (Number(lamports) / 1e9).toLocaleString("en-US", { maximumFractionDigits: 4 })

/** A Solana address shortened, linked to Solana Explorer on this cluster. */
export const AddressLink = ({ address, full = false }: { address: string; full?: boolean }) => (
  <a
    href={explorerAccount(address)}
    target="_blank"
    rel="noreferrer"
    className="break-all underline underline-offset-2"
  >
    {full ? address : shortAccount(address)}
  </a>
)

/** An admin page: its title, a line under it, what it offers on the right, then its sections. */
export function AdminPage({ title, body, actions, children }: {
  title: string
  body?: ReactNode
  actions?: ReactNode
  children: ReactNode
}) {
  return (
    <div className="flex flex-col gap-8 lg:gap-10">
      <header className="flex flex-wrap items-end justify-between gap-x-6 gap-y-4">
        <div className="min-w-0">
          <h1 className="font-display text-4xl leading-[0.95] font-extrabold tracking-[-0.03em] sm:text-5xl">
            {title}
          </h1>
          {body && <p className="mt-2 text-ink-soft">{body}</p>}
        </div>
        {actions}
      </header>
      {children}
    </div>
  )
}

/** One part of a page, with its heading; `id` is where a link elsewhere in the panel lands. */
export function Section({ id, title, body, children, className = "" }: {
  id?: string
  title: string
  body?: ReactNode
  children: ReactNode
  className?: string
}) {
  return (
    <section id={id} aria-labelledby={id && `${id}-title`} className={`flex scroll-mt-28 flex-col gap-4 ${className}`}>
      <div>
        <h2 id={id && `${id}-title`} className="font-display text-2xl font-extrabold sm:text-[28px]">{title}</h2>
        {body && <p className="mt-1 text-sm text-muted">{body}</p>}
      </div>
      {children}
    </section>
  )
}

/** Copies an address, with a toast. */
export function CopyButton({ text, what = "Address" }: { text: string; what?: string }) {
  return (
    <button
      type="button"
      aria-label={`Copy ${what.toLowerCase()}`}
      title={`Copy ${what.toLowerCase()}`}
      onClick={() =>
        navigator.clipboard.writeText(text).then(
          () => toast.success(`${what} copied`),
          () => toast.error("Couldn't copy. Select and copy it.")
        )}
      className="grid size-8 shrink-0 place-items-center rounded-full text-muted transition-colors hover:bg-soft hover:text-ink"
    >
      <Copy size={15} aria-hidden="true" />
    </button>
  )
}
