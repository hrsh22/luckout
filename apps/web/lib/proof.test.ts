import type { DrawProof } from "@luckout/api"
import assert from "node:assert/strict"
import { test } from "node:test"
import { pickDraw } from "./proof.ts"

test("a Draw Proof link picks its own Checkout's card when one transaction finished several Checkouts' Draws", () => {
  const proof = {
    draws: [{ checkout: "theirs", card: 0 }, { checkout: "mine", card: 0 }, { checkout: "mine", card: 1 }]
  } as unknown as DrawProof
  assert.equal(pickDraw(proof, "mine", 0), proof.draws[1])
  assert.equal(pickDraw(proof, "mine", 1), proof.draws[2])
  assert.equal(pickDraw(proof, "mine", 2), undefined)
  assert.equal(pickDraw(proof, "nobody", 0), undefined)
  assert.equal(pickDraw(proof, undefined, undefined), proof.draws[0], "a link naming none shows the first")
})
