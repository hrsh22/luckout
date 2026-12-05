import assert from "node:assert/strict"
import { test } from "node:test"
import { plainly, proofChecks } from "./draw.ts"

// A Draw as GET /draws/:signature answers it: card 9 of a Classic Checkout on the devnet program (4Tziwbh1…), round 0,
// with MagicBlock's answer. Made from the program's rules, since no MagicBlock Draw has landed on a real network yet: the
// first one can replace it.
const PROGRAM = "4Tziwbh1vEDremxPViXgEa91FP3Nv4hUyNmLXMzRK2Z3"
const OUTPUT = "e1b6c305b3d245352406a1f1d0d147e96395906b31399bae9c77d1e36a622842"
const INPUT = "b5aa42ee7272de708180be3f261fd6e72f289aed63194a88f6dc9fa5865c7b4c"
const card9 = {
  checkout: "rDd4jKBhjfBDLcR83boXaFHaWUjwVCAe6A93y57tLUn",
  customer: "5ZNr8ZE8NpwiCyGqHLUYMRVoCRw9RwC5fu2XZp9Kat6D",
  card: 9,
  round: 0,
  seed: "71cb3c0cc72f6b6784bcd6803c173190e6d341fa149e362f36a9b01353c692b1",
  randomness: "f6a3be1e08d5729b64e4693f53451cdc02fa59a957211dbf695b8ecaa68c3d14",
  random: "dfeaf4f4b1c9519ec18884ca872a88d09230e9a30090e160733b6de828c8c835",
  roll: 3_007,
  gameVersion: 1,
  referencePrice: 6_000_000,
  luckyAmount: 6_000_000,
  maxPrice: 7_200_000,
  finalBps: 9_600,
  finalPrice: 5_760_000,
  cashback: 1_440_000,
  request: {
    address: "AtzdzLoHs8wwEz6VfjUxcje2g4s1XA1yfDjbZttz6DmL",
    input: INPUT,
    answer: {
      signature: "the answering transaction",
      oracle: "vrfkfM4uoisXZQPrFiS2brY4oMkU9EWjyvmvqaFd5AS",
      input: INPUT,
      output: OUTPUT,
      proof: { commitmentBase: "00".repeat(32), commitmentHash: "00".repeat(32), scalar: "00".repeat(32) }
    }
  },
  version: {
    name: "Classic",
    premiumBps: 2_000,
    outcomes: [
      { finalBps: 0, chanceBps: 200 },
      { finalBps: 6_000, chanceBps: 300 },
      { finalBps: 7_200, chanceBps: 400 },
      { finalBps: 8_400, chanceBps: 700 },
      { finalBps: 9_600, chanceBps: 2_400 },
      { finalBps: 12_000, chanceBps: 6_000 }
    ]
  }
}

const failing = async (d: typeof card9) => (await proofChecks(d, PROGRAM)).filter((c) => !c.ok).map((c) => c.label)

test("a Draw recomputes exactly, from its Checkout and MagicBlock's answer to its Cashback", async () => {
  const checks = await proofChecks(card9, PROGRAM)
  assert.deepEqual(checks.map((c) => c.label), [
    "Seed",
    "Randomness account",
    "VRF input answered",
    "MagicBlock's value",
    "Random value",
    "Roll",
    "Final Price share",
    "Final Price",
    "Cashback"
  ])
  assert.ok(checks.every((c) => c.ok), JSON.stringify(checks))
})

test("the raw numbers also read plainly", () => {
  assert.equal(plainly("11000", "bps"), "110% of the price")
  assert.equal(plainly("605000", "usdc"), "$0.605")
  assert.equal(plainly("0", "usdc"), "$0.00")
  assert.equal(plainly("9000000", "usdc"), "$9.00")
})

test("a tampered outcome is caught", async () => {
  assert.deepEqual(await failing({ ...card9, roll: 12, finalPrice: 0, cashback: 7_200_000 }), [
    "Roll",
    "Final Price",
    "Cashback"
  ])
  assert.deepEqual(await failing({ ...card9, card: 6 }), [
    "Random value",
    "Roll",
    "Final Price share",
    "Final Price",
    "Cashback"
  ], "another card's draw")
})

test("a Draw tied to another Checkout, round or program, or to a value MagicBlock's answer didn't give, is caught", async () => {
  assert.deepEqual(await failing({ ...card9, round: 1 }), ["Seed", "Randomness account"])
  assert.deepEqual(await failing({ ...card9, checkout: card9.customer }), ["Seed", "Randomness account"])
  assert.deepEqual((await proofChecks(card9, card9.customer)).filter((c) => !c.ok).map((c) => c.label), [
    "Randomness account"
  ])
  const answer = card9.request.answer
  assert.deepEqual(
    await failing({ ...card9, request: { ...card9.request, answer: { ...answer, output: "00".repeat(32) } } }),
    ["MagicBlock's value"]
  )
  assert.deepEqual(
    await failing({ ...card9, request: { ...card9.request, answer: { ...answer, input: "00".repeat(32) } } }),
    ["VRF input answered"]
  )
  const { answer: _, ...unanswered } = card9.request
  assert.deepEqual(await failing({ ...card9, request: unanswered } as never), [
    "VRF input answered",
    "MagicBlock's value"
  ], "no answer found")
})
