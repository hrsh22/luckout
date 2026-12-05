# Draw from MagicBlock's VRF

ADR-0015 took the Draw's randomness from ORAO's VRF. On staging (Solana mainnet), on 2026-11-28, an ORAO Draw cost 0.00186 SOL net, about $0.13: the request took 0.00497 SOL, and ORAO's last fill returned 0.00311. ORAO filled requests 21–31 s after they were made. That is too dear for $0.50 cards, so the smallest Lucky Checkout had to be 2.5 USDC. And it is too slow: a buy answered with the code first and the result half a minute later.

MagicBlock's VRF (github.com/magicblock-labs/solana-vrf, read at commit 692f989; SDK `ephemeral-vrf-sdk` 0.20.0) costs 0.0005 SOL a request, keeps no account of ours, and answers 2–3 slots after the request, with a callback into the program carrying a value its own program has checked against an RFC 9381 proof. So Luckout's Draws move to MagicBlock.

## How a Draw works now

- **`settle` asks once,** as before, for the Lucky cards it confirms, in the same instruction (ADR-0001, amended). The caller seed is the Checkout's and the round's (`draw_seed`). MagicBlock mixes it with the slot, its hash, the time and the request's place in its queue into the VRF input, so nobody knows the input before the request.
- **Each round has its own small account** (`Randomness`, at the Checkout and round). `settle` opens it, paid by our fee payer, and keeps MagicBlock's id for the request in it: the VRF input, read from MagicBlock's queue right after asking.
  - The Checkout's layout doesn't change, so live Checkouts need nothing. Its spare bytes are used up (ADR-0016).
  - It is closed when the round's Draws finish, and its rent (0.0016 SOL) goes back to whoever paid it.
- **The callback only stores the value.** `store_randomness` checks that MagicBlock's scoped VRF identity for this program signed, which only MagicBlock's program can do, and only after checking the proof. It writes the value (sha256 of the VRF output, as MagicBlock hands it over) into the round's account and nothing else.
  - **It can't fail for a round that was asked for.** It needs no payer, no resize, and no other account. The account was opened with the request, and only `finish_draw` (once filled) or `request_again` (once MagicBlock can no longer answer) closes it. A failed answer would show the value without keeping it, which would be a chance to re-roll.
  - **It runs once a round.** MagicBlock takes a request off its queue when it answers it, so it can't answer twice. A second call is refused.
  - **The scoped identity, not the global one.** MagicBlock's older global identity signs callbacks into any program, which could pass its signature on to ours. The scoped one, `PDA(["identity", our program], MagicBlock's program)`, signs only callbacks into ours, for requests only our program could make.
- **`finish_draw` is unchanged after the read.** Anyone may call it. It reads the stored value, and each card's random value is `sha256(value ‖ card)`, then the roll, Cashback and reserve accounting as before. So any Draw can be recomputed from the stored value.
- **The events name both ends.** `DrawRequested` names the round's account and the VRF input. The Draw Proof event names them too, with the value. It is now called `Drawn`, so an ORAO-era record, laid out differently, is never read as one.

## Asking again

- **Only when MagicBlock can no longer answer.** MagicBlock's program removes a request from its queue only when it answers it, which fills our account in the same transaction, or when anyone purges it, 120 s after it was made. Their oracle purges what it hasn't answered by then. So `request_again` requires the round's account to be unfilled and the request to be gone from MagicBlock's queue. Then nobody can answer it any more.
- **Not by expiry alone.** MagicBlock's program doesn't refuse an old answer: an expired request still in the queue can be answered. So the rule reads the queue, not the clock, and the server sends MagicBlock's purge in the same transaction.
- **The cards move to the new round,** as before, and the old account closes. A filled round can't be replaced, so nobody, the operator included, can see a value and then choose another.
- **The server asks again** about two minutes after a request, where ORAO's rule was an hour, with one admin alert for each request that needed it.

## What a buy does

- **It answers once its Draws are finished,** so the code and the Draw's result come together. It waits at most 10 s after delivery for them (`PURCHASE_DRAW_WAIT_MS`). Past that, it answers with the code and the Draw pending, the web keeps checking, Telegram sends the result when it lands, and the reconciler finishes it. The 60 s cap on the whole request stays.
- **The server watches the round's account** every half second after `settle`, and sends `finish_draw` once the value is in. It keeps finishing Draws that anyone else's transaction may have finished first.

## The Draw Proof

- **It names both transactions:** our request (the `settle` or `request_again`) and MagicBlock's answer, where their program checked the proof. It shows the VRF input our program kept, the answer's input, output and proof, the oracle, and the stored value.
- **The browser checks** the seed and the round's account from the Checkout, that the answer was for our input, and that the stored value is sha256 of its output, then recomputes the card's result as before.
- **It doesn't redo the curve maths.** That would need a Ristretto library in the browser. MagicBlock's program checked the proof on Solana in the answering transaction, and a wrong proof fails it, so nothing is stored. The page lists the oracle, output and proof for anyone who wants to check again.

## What we trust

- **One oracle, run by MagicBlock** (`vrfkfM4u…`, the only one on mainnet, read 2026-11-28). It can't choose a value: its key gives one output for each input, and the proof shows it. It can withhold an answer, which forces a new request after two minutes. That is a re-roll only MagicBlock could cause, the same trust ORAO had. The Cashback Cap's fixed amount stays on to limit what it's worth.
- **MagicBlock's upgrade authority** over their VRF program (`Dsjad1Bs…` on mainnet). An upgrade could change how answers are checked or delivered.
- **Their queue, pinned in our build.** Program `Vrf1RNUj…` and queue `Cuj97ggr…` are the same on devnet and mainnet, so every build uses them. If MagicBlock pauses or closes the queue, Lucky cards can't be settled, and wait as Pending, until a new build names another. Normal cards are unaffected.
- **Their queue's layout.** Our program reads the request's id from MagicBlock's queue (the layout at commit 692f989). If they change it, `settle` refuses Lucky cards rather than misread it.

## Cost

- **Per Draw:** MagicBlock's 0.0005 SOL fee, about $0.035, against ORAO's 0.00186. The round's account holds 0.0016 SOL of rent for about a second, and gets it back. The 5.6% margin covers the fee from about $0.65 of Lucky Amount.
- **The smallest Lucky Checkout starts at 0.5 USDC,** the smallest card, so any Lucky card can be bought. Staging was set to it on 2026-11-28.
- **The program** grew 11 KB (local `cargo build-sbf`: 470,952 → 482,040 bytes for devnet, 471,440 → 482,520 for staging), about 0.056 SOL more rent. Each environment's program is extended before its upgrade.
- **Compute,** measured on LiteSVM: `settle` with the request, 13 Lucky cards of 15, is 768 bytes and 91k units; MagicBlock's answer, proof check and callback, 32k of the 300k their oracle allows; finishing 13 Draws, 155k.

## Tests

The program's tests run MagicBlock's real program, its mainnet queue and its oracle's account, copied read-only by `programs/fixtures.sh`. A test oracle holds a VRF key of its own, written into the oracle's account, and answers with real proofs that MagicBlock's program checks. It can't sign as MagicBlock's oracle, so its answers alone are sent without signature checks. The server's tests run MagicBlock's program and queue too, and stand in for the answer by running our callback as their program would.

## Rollout

The program and the server go out together. Staging runs on mainnet with a live Config and Customers. Their layouts don't change, so they load and work after the upgrade.

1. **Pause,** and wait until no Checkout is open: those already admitted settle and draw from ORAO as before. This build can't finish a round asked of ORAO: it has no Randomness account, so the program refuses it rather than misread it, and nothing re-rolls it either.
2. **Extend** the program by the new build's size, upload it, and the owner signs the upgrade in the Admin panel (ADR-0015).
3. **Deploy the server** from the same commit, then unpause.
4. **Prove it** with small money: a Lucky card's code and result come together, its Draw Proof checks, and MagicBlock's answer time and the fee payer's spend are as above.

**Supersedes** ADR-0015's ORAO decisions: "ORAO over MagicBlock", the randomness account check, the hour before asking again, ORAO in the Draw Proof, the cost of a request and the 2.5 USDC smallest Lucky Checkout. The rest of "The Draw can't be re-rolled" stands. Accepted 2026-11-29.
