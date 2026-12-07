import assert from "node:assert/strict"
import { test } from "node:test"
import { searchChoices } from "./choice-search.ts"
import { COUNTRIES } from "./countries.ts"

const countries = [
  { value: "", label: "All countries" },
  ...COUNTRIES.map((c) => ({ value: c.code, label: c.name, also: c.also }))
]
const first = (q: string) => searchChoices(countries, q)[0]?.label

test("the country picker finds a country by its code, a short name, or the start of its name, best match first", () => {
  assert.equal(first("in"), "India", "a code typed whole beats names that only hold it (Argentina, China)")
  assert.equal(first("IN"), "India")
  assert.equal(first("us"), "United States")
  assert.equal(first("uk"), "United Kingdom")
  assert.equal(first("usa"), "United States")
  assert.equal(first("uae"), "United Arab Emirates")
  assert.equal(first("ger"), "Germany")
  assert.deepEqual(
    searchChoices(countries, "korea").map((c) => c.label),
    ["North Korea", "South Korea"],
    "a word inside"
  )
  assert.equal(first("turkey"), "Türkiye")
  assert.equal(first("cote"), "Côte d’Ivoire", "accents don't matter")
  assert.equal(first("  Japan "), "Japan")
  assert.equal(searchChoices(countries, "").length, countries.length, "no search shows them all, in order")
  assert.deepEqual(searchChoices(countries, "qqq"), [])
})
