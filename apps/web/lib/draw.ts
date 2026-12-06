// The Draw Proof's math lives in @luckout/api, so the server's MCP tools recompute Draws with the same code. The checks
// that tie a Draw to its Checkout and to MagicBlock's answer are here: they need Solana's address math, from @solana/kit.
import type { CardDrawProof } from "@luckout/api"
import { type Check, sha256, unhex, verifyCard } from "@luckout/api/draw"
import { address, getAddressEncoder, getProgramDerivedAddress } from "@solana/kit"

export * from "@luckout/api/draw"

/** MagicBlock's VRF program: it checks each answer's proof, then hands the value to our program (ADR-0017). */
export const VRF_PROGRAM = "Vrf1RNUjXmQGjmQrQLvJHs9SNkvDJEsRVFPkfSQUwGz"

/** sha256("luckout-draw" ‖ the Checkout's address ‖ the round), as the program's `draw_seed`. */
export async function drawSeed(checkout: string, round: number) {
  const tag = new TextEncoder().encode("luckout-draw")
  return sha256(new Uint8Array([...tag, ...getAddressEncoder().encode(address(checkout)), round]))
}

/** The round's Randomness account: the only place the program reads that round's value from. */
export const randomnessAccount = async (programId: string, checkout: string, round: number) =>
  (await getProgramDerivedAddress({
    programAddress: address(programId),
    seeds: ["randomness", getAddressEncoder().encode(address(checkout)), Uint8Array.of(round)]
  }))[0]

const row = (label: string, expected: string, recomputed: string): Check => ({
  label,
  expected,
  recomputed,
  ok: expected === recomputed
})

/**
 * Every step of one card's Draw, recomputed in this browser and compared with what the program recorded: the seed and
 * the Randomness account from the Checkout and round, that MagicBlock's answer was for the input the program kept, that
 * the value is sha256 of the answer's output, then the card's random value, roll, outcome, Final Price and Cashback. The
 * proof itself is checked on Solana by MagicBlock's program, in the answering transaction, not here.
 */
export async function proofChecks(d: CardDrawProof, programId: string): Promise<Array<Check>> {
  const answer = d.request.answer
  return [
    row("Seed", d.seed, await drawSeed(d.checkout, d.round)),
    row("Randomness account", d.request.address, await randomnessAccount(programId, d.checkout, d.round)),
    row("VRF input answered", d.request.input, answer?.input ?? "no answer found"),
    row("MagicBlock's value", d.randomness, answer ? await sha256(unhex(answer.output)) : "no answer found"),
    ...(await verifyCard({
      card: d.card,
      game_version: d.gameVersion,
      reference_price: String(d.referencePrice),
      lucky_amount: String(d.luckyAmount),
      max_price: String(d.maxPrice),
      randomness: d.randomness,
      random: d.random,
      roll: d.roll,
      final_bps: d.finalBps,
      final_price: String(d.finalPrice),
      cashback: String(d.cashback)
    }, {
      name: d.version.name,
      premium_bps: d.version.premiumBps,
      outcomes: d.version.outcomes.map((o) => ({ final_bps: o.finalBps, chance_bps: o.chanceBps }))
    }))
  ]
}
