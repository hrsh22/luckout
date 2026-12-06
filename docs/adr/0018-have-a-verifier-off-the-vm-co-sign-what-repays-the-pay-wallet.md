# Have a verifier off the VM co-sign what repays the Pay Wallet

The program takes the operator's word on two things it can't check: that Bitrefill delivered a card (`settle` then repays the Pay Wallet from the Vault), and that an advance pays a real invoice (ADR-0016). The operator, the Pay Wallet and the fee payer are all keys on one VM. Someone who broke into it could admit Checkouts on customers' Balances, settle them as delivered and have the Vault pay the Pay Wallet, up to the daily repay cap, or settle real Checkouts without buying their cards.

Customer signatures, a per-customer allowance for the bot and a limit on bursts were set aside: purchases come in bursts, and the Agent buys without a prompt. Instead, a **verifier**: a second key, off the VM, that must co-sign before money leaves the Vault for the Pay Wallet, and signs only what it has checked for itself.

## What the program does

- **The owner names it, changes it or removes it** (`set_verifier`), as with the guardian. The `VerifierSet` event records each change.
- **While one is named,** a `settle` that confirms any card, and every `advance`, need its signature as well as the operator's. A `settle` that only fails cards, Reclaim, Draws, `pay_refund` and everything else don't: they send nothing to the Pay Wallet.
- **With none, everything is as before.** That is the rollout path, and the way back if the verifier breaks: the owner removes it, in one wallet transaction.
- **A signature is good for one state only.** The verifier checks the chain as it stands, and remembers nothing. So each signed transaction also names, as one more account, a hash of what was checked, and the program lands it only if that still holds:
  - for a `settle`, the Checkout: how many of its cards are delivered, and what it has advanced and owes;
  - for an `advance`, the number of verified advances so far, which Config counts.
    Without this, a server that was broken into could have several settles of one Checkout signed against the same state, each passing alone, and land them all. With it, only the first lands, and the rest fail and are built again. Advances share one count because two Checkouts could pay one invoice. The server makes one payment at a time anyway, so it never waits on that count.

**Where its key lives.** Config's spare bytes are 16, and a key is 32.

- Growing Config was rejected. It ends with the Game Versions list. A field put before the list moves it, so Config would need a new layout, and a rolled-back build would refuse Config and stop everything. A field put after the list moves with it, and an older build adding a Game Version would write over it.
- So 9 spare bytes of Config hold whether a verifier is named (`verifier_set`) and the verified advances so far (`verified_advances`). Its key sits in an account of its own, `Verifier` (seed `verifier`). The owner's wallet pays its rent, about 0.0014 SOL, the first time.
- **The server running now keeps working.** `settle` and `advance` take three optional accounts at the end: the verifier's account, its signature and the state it checked. An older server may leave them out altogether (Anchor's `allow-missing-optionals`). They are needed only once a verifier is named, so the program can go first.
- **A rolled-back build keeps working too.** It reads the new bytes as spare and carries them through. It doesn't ask for the verifier, so it settles as before. No layout changes.

## What the verifier checks

A Cloudflare Worker (`apps/verifier`) holds the key, with its own copy of the secrets it needs. The server sends it each transaction to co-sign, with the invoice's id and access token. The Worker reads everything else for itself: the Checkout and Config from the chain, the invoice from Bitrefill, and the invoice's payment from the chain. It signs only:

- **That exact transaction.** A legacy transaction to our program: compute settings, then the `settle` (and at most the Pay Wallet paying a pending refund of the same Checkout), or the `advance`, the opening of the invoice address's USDC account and the payment. The verifier is a read-only signer named only in the program's check of it, and never the fee payer, so its signature can't carry anywhere else.
- **A `settle` that confirms cards** when:
  - Bitrefill has delivered at least as many of the invoice's cards (not refunded) as the Checkout will have delivered;
  - among the invoice's `incoming_tx_ids`, our Pay Wallet's USDC transfers to the invoice's address each name this Checkout; one naming another Checkout, or none, is refused;
  - the Vault never sends the Pay Wallet more for the Checkout than those transfers paid, and never more than the invoice cost, so paying it twice over buys nothing. What the Vault sends is the delivered cards' Reference Prices, plus any advance or pending refund they don't take, within the price rule below;
  - if Bitrefill didn't deliver every card of the invoice, the undelivered ones go back to the payer. So then the bound is also what the delivered cards cost now, priced by Bitrefill. Marking a dear card delivered in place of a cheap one, then keeping Bitrefill's refund too, gains nothing.
- **An `advance` with its payment** when:
  - the invoice is unpaid and wants USDC;
  - the payment goes to its address's USDC account, is exactly its `altBasePrice`, comes from the Pay Wallet and names the Checkout advanced;
  - that address doesn't already hold USDC, so a payment made a moment before Bitrefill noticed it isn't made again.

  The advance is never more than the payment.
- **The state it checked** is the one the transaction names (above). If they differ, the server read the chain a moment apart from the Worker: the Worker answers "build it again", not a refusal.

**Every refusal** goes back to the server with its reason, and to the admins' Telegram chat from the Worker itself, so a server that was broken into can't hide it. The server's calls carry a shared token, which only keeps strangers out: the checks are what keep the money safe.

**A payment names its Checkout.** Every payment, a float-only one too, puts the Checkout's address on its USDC transfer as one more read-only account, as Solana Pay's reference does. The token program passes over it. It costs 33 bytes and no compute, and it stays on the chain, so the Worker keeps no state. An invoice paid for one Checkout can never stand behind another.

**The price rule.** Reference Prices and invoices match today: staging's paid invoices (2026-11-28) cost exactly their cards' Reference Prices, and the server never pays an invoice that costs more than them. An invoice can cost less when a card's price falls between its admission and its order, which is at most an hour for a Checkout that waited for the float. So the Vault may repay up to 2% more than was paid, and at least 5 cents more. That is the most a bad report can take from a payment, still within the daily repay cap.

**Invoices on a customer's own Bitrefill account** are read as a guest's are: with the Worker's guest login and the invoice's access token, which the server forwards, as delivery reads them today (ADR-0012). No customer's Bitrefill login leaves the server. A forged answer is still impossible: the Worker asks Bitrefill itself, and a token for another invoice only shows that invoice, whose payment doesn't name this Checkout.

**Its own Bitrefill client.** The Worker logs in with a guest client of its own, registered like the server's but for `client_credentials` only. The VM never holds its secret, nor the Worker the server's, and each lapses after 90 days on its own.

## What the server does

- **It asks the verifier** whenever the program names one, for each settle that confirms a card and each payment that advances. It checks the signature, then saves and sends the transaction as before. That adds about a second, before the Draw's 10-second wait (ADR-0017), which is unchanged.
- **When the verifier is down or slow,** it asks twice more within seconds, then the checkout waits and the reconciler tries again with its backoff. The settlement waits, but codes still show as soon as Bitrefill delivers, and the float still pays the checkouts it covers. The Monitor tells the admins when a settlement has waited over 10 minutes.
- **When it refuses,** the transaction is never sent as it is. A settlement's cards go `stuck`, and the admins hear at once. Retry now brings them back, for instance once the owner has removed a verifier that refused wrongly. A refused advance has paid nothing, so its checkout is refunded in full.
- The server refuses to start if the verifier's key is among its own.

## What it doesn't stop

- A stolen VM can still spend customers' Balances on real cards of its choosing, since customers don't sign. The Vault repays only what the Pay Wallet paid Bitrefill for cards it delivered.
- We trust Bitrefill's answers and our RPC's. The cap at the invoice's cost reads `detected_payment_info.price` as what the invoice cost, not what it received: still to confirm with Bitrefill.
- A partly delivered invoice whose delivered cards got more than 2% cheaper since the order is refused. An admin removes the verifier and presses Retry now. Partial deliveries are rare, and such a drop rarer.

## Later

Moving the owner and the upgrade authority to a Squads multisig with a time lock (ADR-0015) is a separate production step. Until then, the owner's wallet alone names or removes the verifier.

## Rollout

1. **The program**, extended first and upgraded in place. Nothing changes until a verifier is named.
2. **The server.** Its payments name their Checkouts from then on.
3. **The Worker**, with its secrets, and the server's `VERIFIER_URL` and `VERIFIER_TOKEN`.
4. **The owner names the verifier** in the Admin panel, once no Checkout paid before step 2 is still waiting to settle (its payment names no Checkout).

**Amends** ADR-0015's "A stolen operator key gets no more than today" and ADR-0016's advance, which now also need the verifier once it's named. Accepted 2026-12-01.

**Amended 2026-12-01 (its Bitrefill client renews itself).** The Worker keeps its one guest client in Workers KV, seeded from its secrets while KV is empty. A daily Cron Trigger registers a new one once 14 days or less are left, checks that it logs in, then keeps it. A login Bitrefill refuses (`invalid_client`) does the same at once, at most once an hour. It tells the admins' chat of each renewal and each failure. An invoice made under any client stays readable with another's login, so a renewal on either side breaks nothing.
