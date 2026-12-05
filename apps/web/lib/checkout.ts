"use client"

import { CartQuoteRequest, type Mode, type Quote } from "@luckout/api"
import { useAtomValue } from "@effect/atom-react"
import { Effect } from "effect"
import { Atom } from "effect/reactivity"
import { useRouter } from "next/navigation"
import { useMemo } from "react"
import { request, settled, TimedOut } from "./api"
import type { CartCard } from "./cart"
import { checkoutRequest } from "./checkout-terms.ts"
import { luckyCheckout, playable } from "./modes"
import { dataOf, live, orIdle, readFamily, useAction, useProgram } from "./queries"
import { useSession } from "./session"

/** One card of a checkout, with the key that makes it one purchase however often the checkout is sent. */
export interface Unit {
  readonly line: CartCard
  readonly key: string
}

interface CartItem {
  readonly voucherId: string
  readonly value: string
  readonly mode: Mode
}

const cartQuote = readFamily(
  (items: ReadonlyArray<CartItem>) => (c) => c.catalog.quoteCart({ payload: new CartQuoteRequest({ items }) }),
  {
    stale: "20 seconds",
    keys: { quoteCart: [] }
  }
)
const liveCartQuote = Atom.family((items: ReadonlyArray<CartItem>) =>
  Atom.withServerValueInitial(live(cartQuote(items), { every: () => 20_000 }))
)

/**
 * Several cards priced together, as the program would admit them now (ADR-0013): each Lucky card on the reserve the
 * cards before it left, Normal when there's none left for it, or too little for a cent of Cashback (playable), and every
 * Lucky card Normal when together they play less than the smallest Lucky Checkout (luckyCheckout). One quote per unit,
 * in order, once it's in. Renewed as it goes stale while in sight; off (`active` false), it keeps its last quote.
 */
export const useCartQuote = (units: ReadonlyArray<Unit>, active = true) => {
  const min = dataOf(useProgram())?.minLuckyCheckout
  const items = units.map(({ line }): CartItem => ({ voucherId: line.voucherId, value: line.value, mode: line.mode }))
  const result = useAtomValue(orIdle(items.length > 0 && (active ? liveCartQuote(items) : cartQuote(items))))
  const q = dataOf(result)
  const quotes = useMemo(() => q && q.length === units.length ? luckyCheckout(q.map(playable), min) : undefined, [
    q,
    units.length,
    min
  ])
  return { result, quotes }
}

/**
 * Buys several cards as one checkout, exactly as each quote showed (its mode too, Normal when the reserve couldn't
 * cover a Lucky card), then shows the order. A checkout the server is still placing when the request times out is
 * sent again with the same keys, which returns the same purchases.
 */
export const useCheckout = (onBought?: (keys: ReadonlyArray<string>) => void) => {
  const { token, refresh } = useSession()
  const router = useRouter()
  return useAction((items: ReadonlyArray<Unit & { quote: Quote }>) => {
    const payload = checkoutRequest(items)
    const create = (timeout?: "150 seconds") =>
      request((c) => c.purchases.createCart({ payload }), { endSession: !!token, ...(timeout ? { timeout } : {}) })
    return create("150 seconds").pipe(
      Effect.catchTag("TimedOut", (_: TimedOut) => create()),
      Effect.tap((bought) =>
        Effect.sync(() => {
          onBought?.(items.map((i) => i.key))
          router.push(`/purchases?order=${bought[0]?.checkoutId ?? ""}`)
        })
      ),
      // What this email has used of Bitrefill's limits just moved, and so did the reserve the Cart's quotes read.
      settled({ purchases: [], checkoutEmail: [], quoteCart: [] }),
      Effect.ensuring(Effect.sync(() => void refresh().catch(() => {})))
    )
  })
}
