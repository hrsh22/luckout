"use client"

import { Spacers } from "@/components/odds"
import { usdDown, usdUp } from "@/lib/format"
import {
  AMPLE_RESERVE,
  cashbackChanceBps,
  MODES,
  type PricedOutcome,
  pricedOutcomes,
  RECOMMENDED,
  simpleQuote
} from "@/lib/modes"
import { modePalette, slabColor } from "@/lib/palette"
import { motion } from "motion/react"
import { useState } from "react"

const PRICE = 20_000_000

const label = (o: PricedOutcome, whole: boolean) =>
  o.price === 0
    ? "got it all back: 100% off"
    : o.cashback > 0
    ? `got ${whole ? `${o.pct}%` : usdDown(o.cashback)} back, paid ${usdUp(o.price)}`
    : `no cashback, paid ${usdUp(o.price)}`

/**
 * The four modes for a $20 card, and the chosen one's odds drawn: 100 buyers, each dot what one of them paid. The
 * tiles are the switch. Each mode at its best (all of the price in the Draw), whatever today's reserve: the shop
 * prices from the live one.
 */
export function ModeOdds() {
  const [index, setIndex] = useState(() => MODES.findIndex((m) => m.name === RECOMMENDED))
  const m = MODES[index]!
  const pal = modePalette(m.mode)
  const q = simpleQuote(m, PRICE, AMPLE_RESERVE)
  const outcomes = pricedOutcomes(m, q)
  const cells = outcomes.flatMap((o) => Array.from({ length: o.chanceBps / 100 }, () => o))

  // Four across and side by side only when its own box is wide enough: the landing page's full width, not the docs' text column.
  return (
    <div className="@container flex flex-col gap-4">
      <div role="radiogroup" aria-label="Mode" className="grid grid-cols-2 gap-3 @3xl:grid-cols-4 @3xl:gap-4">
        {MODES.map((x, i) => {
          const p = modePalette(x.mode)
          return (
            <button
              key={x.name}
              type="button"
              role="radio"
              aria-checked={i === index}
              onClick={() => setIndex(i)}
              className="flex min-h-[176px] flex-col rounded-[2.1rem] p-5 text-left ring-ink outline-none transition-[box-shadow,translate] hover:-translate-y-0.5 focus-visible:ring-4 focus-visible:ring-lilac/60 aria-checked:ring-4 @3xl:min-h-[230px] @3xl:p-7"
              style={{ background: p.tile, color: p.ink }}
            >
              <span className="flex flex-wrap items-center gap-2">
                <span className="font-display text-2xl font-extrabold @3xl:text-[30px]">{x.name}</span>
                {x.name === RECOMMENDED && <span className="pill">Recommended</span>}
              </span>
              <span className="font-display mt-3 text-4xl font-extrabold @3xl:mt-4 @3xl:text-5xl">
                {usdUp(simpleQuote(x, PRICE, AMPLE_RESERVE).maxPrice)}
              </span>
              <span className="opacity-75">
                {x.premiumBps ? `up front, +${x.premiumBps / 100}%` : "exactly the price"}
              </span>
              <span className="mt-auto pt-4 text-[15px]">
                {x.premiumBps
                  ? (
                    <>
                      <b>{cashbackChanceBps(x) / 100}%</b> get cashback
                    </>
                  )
                  : <span className="opacity-80">No Draw</span>}
              </span>
            </button>
          )
        })}
      </div>

      <figure className="card grid gap-8 p-6 sm:p-8 @3xl:grid-cols-[minmax(0,340px)_1fr] @3xl:items-center">
        <div className="mx-auto grid w-full max-w-[340px] grid-cols-10 gap-1.5" aria-hidden="true">
          {cells.map((o, i) => (
            <motion.span
              key={i}
              className="aspect-square rounded-full"
              initial={false}
              animate={{ backgroundColor: slabColor(o), scale: o.price === 0 ? 1.12 : 1 }}
              transition={{ duration: 0.35, delay: i * 0.004 }}
            />
          ))}
        </div>

        <div className="flex flex-col gap-5">
          <figcaption className="font-display text-3xl font-extrabold">
            100 people buy a $20 card on {m.name}
          </figcaption>
          <ul className="grid gap-2 text-[15px] sm:grid-cols-2" aria-live="polite">
            {outcomes.map((o) => (
              <li key={`${o.pct}-${o.cashback === 0}`} className="flex items-center gap-2">
                <span
                  className="size-3 shrink-0 rounded-full"
                  style={{ background: slabColor(o) }}
                  aria-hidden="true"
                />
                <span>
                  <b>{o.chanceBps / 100}</b> {label(o, q.luckyAmount === PRICE)}
                </span>
              </li>
            ))}
            <Spacers used={outcomes.length} />
          </ul>
          <p className="rounded-2xl p-4 text-[15px]" style={{ background: pal.soft, color: pal.ink }}>
            {m.premiumBps ? `All pay +${m.premiumBps / 100}% up front.` : "All pay exactly the price."}{" "}
            All get the card.
          </p>
        </div>
      </figure>
    </div>
  )
}
