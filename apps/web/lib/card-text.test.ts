import assert from "node:assert/strict"
import { test } from "node:test"
import { cardDescription, cardTitle, worksIn } from "./card-text.ts"

test("a card's title says gift card once, and its search result its amounts and where it works", () => {
  assert.equal(cardTitle("Zomato India"), "Zomato India gift card")
  assert.equal(cardTitle("Uber Eats Gift Card"), "Uber Eats Gift Card", "a name that says it already stays")
  assert.equal(worksIn({ countryCode: "XI" }), "Works worldwide")
  assert.equal(
    worksIn({ countryCode: "AE", countryName: "United Arab Emirates" }),
    "Works in United Arab Emirates only"
  )
  const zomato = {
    name: "Zomato India",
    countryCode: "IN",
    countryName: "India",
    currency: "INR",
    faceValues: { min: 100, max: 10_000 }
  }
  assert.equal(
    cardDescription(zomato),
    "Zomato India gift card (₹100 – ₹10,000), paid in USDC on Solana. Works in India only. Pay the price, or add a " +
      "little for a shot at cashback."
  )
  assert.ok(cardDescription(zomato).length <= 160, "fits a search result")
  assert.equal(
    cardDescription({ name: "Dinner Box", countryCode: "XI", currency: "USD" }),
    "Dinner Box gift card, paid in USDC on Solana. Works worldwide. Pay the price, or add a little for a shot at cashback.",
    "a card with no amounts to compare says none"
  )
})
