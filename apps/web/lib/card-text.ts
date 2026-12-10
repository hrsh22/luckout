import { countryName, WORLDWIDE } from "./countries.ts"
import { faceValueRange } from "./format.ts"

/** A card as a page or a search result names it. */
interface Named {
  readonly name: string
  readonly countryCode: string
  readonly countryName?: string | undefined
  readonly currency: string
  readonly faceValues?: { readonly min: number; readonly max: number } | undefined
}

/** "Zomato India gift card"; a name that already says so stays as it is. */
export const cardTitle = (name: string) => /gift ?card/i.test(name) ? name : `${name} gift card`

/** "Works in India only", or "Works worldwide". */
export const worksIn = (c: Pick<Named, "countryCode" | "countryName">) =>
  c.countryCode === WORLDWIDE ? "Works worldwide" : `Works in ${countryName(c.countryCode, c.countryName)} only`

/** A card's search result: its amounts, where it works, and how it's paid for here. */
export const cardDescription = (c: Named) =>
  `${cardTitle(c.name)}${c.faceValues ? ` (${faceValueRange(c.currency, c.faceValues)})` : ""}, paid in USDC on ` +
  `Solana. ${worksIn(c)}. Pay the price, or add a little for a shot at cashback.`
