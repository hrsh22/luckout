import type { Purchase } from "@luckout/api"

/** The Purchases page's views: cards still to use, cards marked used, or everything. */
export type Shelf = "unused" | "used" | "all"

/**
 * Still to use: delivered and not marked used, or on its way. A refunded or unbought purchase was never a card to use,
 * so only All shows it; a used card is always a delivered one (the server marks no other).
 */
const toUse = (p: Purchase) =>
  !p.usedAt && (p.status === "delivered" || p.status === "pending" || p.status === "waiting")

export const onShelf = (p: Purchase, shelf: Shelf) => shelf === "all" || (shelf === "used" ? !!p.usedAt : toUse(p))

export const shelfCounts = (purchases: ReadonlyArray<Purchase>): Record<Shelf, number> => ({
  unused: purchases.filter(toUse).length,
  used: purchases.filter((p) => p.usedAt).length,
  all: purchases.length
})

/** Opens on the cards still to use; with none, on everything rather than an empty shelf. */
export const firstShelf = (counts: Record<Shelf, number>): Shelf => counts.unused > 0 ? "unused" : "all"
