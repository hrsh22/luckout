"use client"

import { Combobox } from "@base-ui/react/combobox"
import { Select as Base } from "@base-ui/react/select"
import { Check, ChevronDown, Search } from "lucide-react"
import { type CSSProperties, type ReactNode, useMemo, useState } from "react"
import { searchChoices } from "@/lib/choice-search"

/** One choice in a dropdown: what it stores, what it says, and an optional mark before the words (a dot, a flag). */
export interface Choice<V extends string> {
  value: V
  label: string
  icon?: ReactNode
  /** Other names a search finds it by ("UK", "Turkey"). */
  also?: ReadonlyArray<string> | undefined
}

// Our dropdowns look like the account menu: a white popup with round corners, soft rows, a tick on the chosen one.
const popup =
  "origin-[var(--transform-origin)] rounded-[1.5rem] bg-white p-1.5 shadow-pop ring-1 ring-ink/5 outline-none transition-[scale,opacity] duration-150 data-[ending-style]:scale-95 data-[ending-style]:opacity-0 data-[starting-style]:scale-95 data-[starting-style]:opacity-0"
const row =
  "flex min-h-11 cursor-pointer items-center gap-3 rounded-2xl px-3 text-[15px] font-medium text-ink outline-none select-none data-[highlighted]:bg-soft"
const trigger =
  "inline-flex cursor-pointer items-center justify-between gap-2 outline-none select-none focus-visible:ring-4 focus-visible:ring-lilac/25 data-[disabled]:cursor-default data-[disabled]:opacity-60"

/** A dropdown for a few choices. `label` names it for screen readers; `className` and `style` shape its button. */
export function Select<V extends string>(
  { value, onChange, choices, label, disabled, className = "", style }: {
    value: V
    onChange: (value: V) => void
    choices: ReadonlyArray<Choice<V>>
    label: string
    disabled?: boolean | undefined
    className?: string
    style?: CSSProperties
  }
) {
  const chosen = choices.find((c) => c.value === value)
  return (
    <Base.Root
      value={value}
      onValueChange={(v) => v !== null && onChange(v as V)}
      items={choices.map((c) => ({ value: c.value, label: c.label }))}
      disabled={disabled ?? false}
    >
      <Base.Trigger aria-label={label} className={`${trigger} ${className}`} style={style}>
        <span className="flex min-w-0 items-center gap-2 truncate">
          {chosen?.icon}
          <Base.Value>{() => chosen?.label}</Base.Value>
        </span>
        <Base.Icon className="flex shrink-0 opacity-60">
          <ChevronDown size={16} />
        </Base.Icon>
      </Base.Trigger>
      <Base.Portal>
        {/* Below the button, never over it as the browser's own does. */}
        <Base.Positioner sideOffset={8} align="start" alignItemWithTrigger={false} className="z-50 outline-none">
          <Base.Popup className={`min-w-[max(var(--anchor-width),11rem)] ${popup}`}>
            <Base.List className="max-h-[min(22rem,var(--available-height))] overflow-y-auto">
              {choices.map((c) => (
                <Base.Item key={c.value} value={c.value} className={row}>
                  {c.icon}
                  <Base.ItemText className="flex-1">{c.label}</Base.ItemText>
                  <Base.ItemIndicator className="flex">
                    <Check size={16} />
                  </Base.ItemIndicator>
                </Base.Item>
              ))}
            </Base.List>
          </Base.Popup>
        </Base.Positioner>
      </Base.Portal>
    </Base.Root>
  )
}

/**
 * A dropdown for a long list, with a search box at its top that opens ready to type in. The search finds a choice by
 * its value ("in"), another name ("uk") or any part of its name, best match first (lib/choice-search).
 */
export function SearchSelect<V extends string>(
  { value, onChange, choices, label, placeholder, empty, className = "" }: {
    value: V
    onChange: (value: V) => void
    choices: ReadonlyArray<Choice<V>>
    label: string
    placeholder: string
    empty: string
    className?: string
  }
) {
  const [query, setQuery] = useState("")
  const found = useMemo(() => searchChoices(choices, query), [choices, query])
  const chosen = choices.find((c) => c.value === value) ?? null
  return (
    <Combobox.Root
      items={choices as Array<Choice<V>>}
      filteredItems={found}
      filter={null}
      inputValue={query}
      onInputValueChange={setQuery}
      onOpenChange={(open) => !open && setQuery("")}
      value={chosen}
      onValueChange={(c) => c && onChange(c.value)}
      itemToStringLabel={(c) => c.label}
      isItemEqualToValue={(a, b) => a.value === b.value}
      autoHighlight
    >
      <Combobox.Trigger aria-label={label} className={`${trigger} ${className}`}>
        {/* Node and browsers name a few places differently ("Falkland Islands (Islas Malvinas)"); either is fine. */}
        <span className="flex min-w-0 items-center gap-2 truncate" suppressHydrationWarning>
          {chosen?.icon}
          {chosen?.label}
        </span>
        <ChevronDown size={18} className="shrink-0 text-muted" />
      </Combobox.Trigger>
      <Combobox.Portal>
        <Combobox.Positioner sideOffset={8} align="start" className="z-50 outline-none">
          <Combobox.Popup
            aria-label={label}
            className={`flex max-h-[min(26rem,var(--available-height))] w-[max(var(--anchor-width),16rem)] max-w-[var(--available-width)] flex-col ${popup}`}
          >
            <label className="relative m-1 mb-1.5 block">
              <span className="sr-only">{placeholder}</span>
              <Search
                size={18}
                className="pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2 text-muted"
                aria-hidden="true"
              />
              <Combobox.Input placeholder={placeholder} className="field !h-11 !rounded-full !pl-10" />
            </label>
            <Combobox.Empty className="px-3 py-4 text-sm text-muted empty:hidden">{empty}</Combobox.Empty>
            <Combobox.List className="min-h-0 flex-1 scroll-py-1.5 overflow-y-auto overscroll-contain empty:hidden">
              {(c: Choice<V>) => (
                <Combobox.Item key={c.value} value={c} className={row}>
                  {c.icon}
                  <span className="flex-1 truncate" suppressHydrationWarning>{c.label}</span>
                  <Combobox.ItemIndicator className="flex">
                    <Check size={16} />
                  </Combobox.ItemIndicator>
                </Combobox.Item>
              )}
            </Combobox.List>
          </Combobox.Popup>
        </Combobox.Positioner>
      </Combobox.Portal>
    </Combobox.Root>
  )
}
