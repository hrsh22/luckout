"use client"

import { dollars, solField, toLamports, toMicro, typedAmount } from "@/lib/format"

/**
 * An amount field with quick picks, in USDC or, with `sol`, in SOL. Everything stays in base units (micro-USDC, or
 * lamports with `sol`: a pick's `micro` too) except what's typed.
 */
export function AmountField({ value, onChange, picks, label, sol = false }: {
  value: string
  onChange: (v: string) => void
  picks: ReadonlyArray<{ label: string; micro: number }>
  label: string
  sol?: boolean
}) {
  const [parse, field] = sol ? [toLamports, solField] : [toMicro, dollars]
  return (
    <div className="flex flex-col gap-3">
      <label className="relative block">
        <span className="sr-only">{label}</span>
        <span
          className={`font-display pointer-events-none absolute top-1/2 -translate-y-1/2 text-3xl font-extrabold text-muted ${
            sol ? "right-5" : "left-5"
          }`}
        >
          {sol ? "SOL" : "$"}
        </span>
        <input
          className={`field font-display !h-14 !rounded-[1.25rem] !text-3xl !font-extrabold ${
            sol ? "!pr-24 !pl-5" : "!pl-11"
          }`}
          inputMode="decimal"
          value={value}
          onChange={(e) => onChange(typedAmount(e.target.value))}
          aria-invalid={value !== "" && !(parse(value) > 0)}
        />
      </label>
      <div className="flex flex-wrap gap-2">
        {picks.map((p) => (
          <button
            key={p.label}
            type="button"
            onClick={() => onChange(field(p.micro))}
            aria-pressed={parse(value) === p.micro}
            className="h-9 rounded-full bg-soft px-4 text-sm font-semibold transition-colors hover:bg-[#ebe9f3] aria-pressed:bg-ink aria-pressed:text-white"
          >
            {p.label}
          </button>
        ))}
      </div>
    </div>
  )
}
