/** What a search in a dropdown matches: a choice's value, its name, and other names it goes by. */
export interface Searchable {
  value: string
  label: string
  /** Other names a search finds it by ("UK", "Turkey"). */
  also?: ReadonlyArray<string> | undefined
}

/** Lower case, accents dropped: "côte" and "Cote" are the same search. */
const plain = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()

/**
 * How well a choice answers a search, best first: its value or another name typed whole ("in", "uk"), a name that
 * starts with it ("ind"), a name with a word that starts with it ("korea"), then any name holding it. -1 is no match.
 */
export const searchRank = (c: Searchable, query: string) => {
  const q = plain(query.trim())
  if (q === "") return 0
  const names = [c.label, ...(c.also ?? [])].map(plain)
  if (plain(c.value) === q || names.includes(q)) return 0
  if (names.some((n) => n.startsWith(q))) return 1
  if (names.some((n) => n.split(/[^\p{L}\p{N}]+/u).some((w) => w.startsWith(q)))) return 2
  return names.some((n) => n.includes(q)) ? 3 : -1
}

/** The choices a search finds, best first, keeping their own order among equals. All of them for no search. */
export const searchChoices = <C extends Searchable>(choices: ReadonlyArray<C>, query: string): Array<C> =>
  choices
    .map((c, i) => ({ c, i, rank: searchRank(c, query) }))
    .filter((x) => x.rank >= 0)
    .sort((a, b) => a.rank - b.rank || a.i - b.i)
    .map((x) => x.c)
