"use client"

import { OddsBar } from "@/components/odds"
import { shownCashbackBps, shownOutcomes, usdCents, usdUp } from "@/lib/format"
import { cashbackChanceBps, MODES, playable, pricedOutcomes, RECOMMENDED, sameMode, simpleQuote } from "@/lib/modes"
import { modePalette } from "@/lib/palette"
import { useReserve } from "@/lib/queries"
import type { Mode } from "@luckout/api"
import { Check, LoaderCircle } from "lucide-react"
import { motion } from "motion/react"

/**
 * The four ways to pay, as tiles in their own colours. With a price, each tile says what you'd pay
 * now and the most you could get back; without one, it shows the odds for a $20 card. Until the
 * Free Reserve is read, lucky tiles show no amounts: the reserve could change them. Where the Cashback Cap is a
 * tile's most back, it's the same on each such tile, so it's said once below them instead.
 */
export function ModePicker(
  { value, onChange, price, savedDefault, saving, compact = false, label = "How do you want to pay?" }: {
    /** undefined while the account is still loading: nothing is marked as chosen yet. */
    value: Mode | undefined
    onChange: (m: Mode) => void
    /** Reference Price in micro-USDC, when a card and amount are chosen. */
    price?: number | undefined
    /** The account's saved Default Mode, marked on its tile. */
    savedDefault?: Mode | undefined
    /** A mode being saved right now shows a spinner. */
    saving?: Mode | undefined
    /** Shorter tiles, for Welcome, where the whole step should fit a laptop screen. */
    compact?: boolean
    label?: string
  }
) {
  const reserve = useReserve()
  // The most back on a capped tile, in cents.
  let cap = 0
  const tiles = (
    <div role="radiogroup" aria-label={label} className="grid gap-3 sm:grid-cols-2">
      {MODES.map((m) => {
        const selected = value !== undefined && sameMode(value, m.mode)
        const p = modePalette(m.mode)
        const example = price ?? 20_000_000
        const quote = m.premiumBps === 0 || reserve !== undefined ? simpleQuote(m, example, reserve) : undefined
        const outcomes = quote && pricedOutcomes(m, quote)
        // As the card's outcome list shows them: the chance and the best Cashback read from these, like the bar.
        const rows = quote && outcomes && shownOutcomes(quote.maxPrice, outcomes)
        const best = rows?.at(-1)
        // Too little reserve for a cent of Cashback on this price (none at all included): a purchase in this mode is
        // bought at Normal (playable), so the tile says the reserve is used up. With a card, it can't be picked; as a
        // Default Mode it still can, and each purchase falls back to Normal until the reserve has room again.
        const usedUp = m.premiumBps > 0 && !!quote && playable({ mode: m.mode, ...quote }).mode === "normal"
        const blocked = usedUp && price !== undefined
        // Only part of the price plays: the most back is the Cashback Cap.
        const capped = !usedUp && !!quote && quote.luckyAmount < example
        if (capped && best) cap = Math.max(cap, best.cashback)
        // When only part of the price plays (a small Cashback Reserve), the extra is less than the mode's
        // percentage of the price: say what it really is.
        const extra = quote && quote.luckyAmount < example
          ? `+${usdUp(quote.maxPrice - example)}`
          : `+${m.premiumBps / 100}%`
        const chance = (rows ? shownCashbackBps(rows) : cashbackChanceBps(m)) / 100
        return (
          <motion.button
            key={m.name}
            type="button"
            role="radio"
            aria-checked={selected}
            disabled={blocked}
            onClick={() => onChange(m.mode)}
            whileTap={{ scale: blocked ? 1 : 0.98 }}
            className={`relative flex flex-col overflow-hidden rounded-[1.75rem] text-left transition-shadow outline-none focus-visible:ring-4 focus-visible:ring-lilac/40 disabled:cursor-not-allowed disabled:opacity-60 ${
              compact ? "min-h-[112px] p-4" : "min-h-[148px] p-5"
            }`}
            style={{
              background: selected ? p.tile : "#fff",
              color: selected ? p.ink : undefined,
              boxShadow: selected ? "0 24px 40px -28px rgb(22 18 43 / 0.55)" : "var(--shadow-card)"
            }}
          >
            <span className="flex items-center gap-2">
              <span
                className="size-3 rounded-full"
                style={{ background: selected ? p.ink : p.solid }}
                aria-hidden="true"
              />
              <span className="font-display text-2xl font-extrabold">{m.name}</span>
              {savedDefault && sameMode(savedDefault, m.mode)
                ? (
                  <span
                    className="pill ml-1"
                    style={{ background: selected ? "rgb(255 255 255 / 0.55)" : p.soft, color: p.ink }}
                  >
                    Your default
                  </span>
                )
                : m.name === RECOMMENDED && (
                  <span
                    className="pill ml-1"
                    style={{ background: selected ? "rgb(255 255 255 / 0.55)" : p.soft, color: p.ink }}
                  >
                    Recommended
                  </span>
                )}
              <span
                className="ml-auto grid size-7 place-items-center rounded-full"
                style={{ background: selected ? p.ink : "var(--color-soft)" }}
                aria-hidden="true"
              >
                {saving && sameMode(saving, m.mode)
                  ? <LoaderCircle size={16} className="animate-spin" color={selected ? "#fff" : undefined} />
                  : selected && <Check size={16} strokeWidth={3} color="#fff" />}
              </span>
            </span>
            <span className={`mt-1 text-[15px] ${selected ? "opacity-80" : "text-ink-soft"}`}>
              {m.premiumBps === 0
                ? price ? `Pay ${usdUp(example)}, exactly the price` : "Exactly the price, no Draw"
                : usedUp
                ? "No cashback right now: reserve used up"
                : price && quote
                ? `Pay ${usdUp(quote.maxPrice)} now, ${extra}`
                : `${extra} up front`}
            </span>
            <span className={`mt-auto ${compact ? "pt-2" : "pt-4"}`}>
              {m.premiumBps === 0
                ? (
                  <span className={`text-sm ${selected ? "opacity-80" : "text-muted"}`}>
                    No cashback, no surprises.
                  </span>
                )
                : !usedUp && (
                  <>
                    {outcomes
                      ? <OddsBar outcomes={outcomes} className="h-2" />
                      : <span className="skeleton block h-2 rounded-full" />}
                    <span className={`mt-2 block text-sm ${selected ? "opacity-85" : "text-muted"}`}>
                      <b className="font-semibold">{chance}%</b> get cashback
                      {best && !capped && (
                        <>
                          , up to {best.free
                            ? price ? "all of it" : `all ${usdCents(best.cashback)}`
                            : price || best.cashback < 100
                            ? usdCents(best.cashback)
                            : `$${Math.floor(best.cashback / 100)}`}
                          {price ? "" : " on a $20 card"}
                        </>
                      )}
                    </span>
                  </>
                )}
            </span>
          </motion.button>
        )
      })}
    </div>
  )
  return (
    <>
      {tiles}
      {cap > 0 && <p className="text-sm text-muted">Cashback is capped at {usdCents(cap)} right now.</p>}
    </>
  )
}
