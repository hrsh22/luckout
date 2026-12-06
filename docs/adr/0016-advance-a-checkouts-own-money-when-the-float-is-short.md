# Advance a Checkout's own money when the float is short

The Pay Wallet's float pays each Checkout's Bitrefill invoice, and `settle` repays it from the Vault once the cards are delivered (ADR-0015). A Checkout bigger than the free float waited uncharged for up to an hour, and was then cancelled. The float was meant to make purchases instant, but it was capping their size. Keeping a float as big as the biggest Cart would leave hundreds of dollars on a hot key for nothing.

ADR-0015 rejected "the program paying invoices straight from the Vault", because the money would leave before delivery, and a failed card would then be refunded from the Vault before Bitrefill refunds us. This reverses that for the **shortfall only**. The float still pays what it can, and nothing but the shortfall leaves early.

## What the program does

- **`advance`, signed by the operator,** sends part of one Checkout's own money from the Vault to the Pay Wallet, and records it on that Checkout and as a total on Config.
  - It is only ever that Checkout's money. A Checkout's advance never exceeds its Pending cards' Reference Prices.
  - It counts against the daily repay cap, as `settle`'s repayments do, and it fails when the cap has no room: unlike a repayment, nothing can wait as Proceeds instead. What stolen operator and Pay Wallet keys can move in a day stays what it was.
  - **Amended by ADR-0018:** once the owner names a verifier, it also needs the verifier's signature, which it gives only when the same transaction pays exactly an unpaid invoice's price and names this Checkout.
  - It is refused while the program is paused.
- **`settle` takes delivered cards from the advance first.** What a delivered card owes the Pay Wallet is covered by the Checkout's advance before anything is repaid, and only the rest counts against the cap.
- **A failed or reclaimed card is still due its full Maximum Price.** What the Vault still holds for it goes to the Balance at once. The part of the advance the Checkout's remaining Pending cards no longer back has already paid Bitrefill, so it becomes a **pending refund**: an exact amount on that Checkout, totalled on Config.
  - The Vault never pays it with money it doesn't hold for that customer. Other customers' Balances, the Cashback Reserve and Proceeds are never touched.
  - Delivered cards take the advance before failed ones, so the customer is owed as little as possible.
  - The Checkout stays open, and keeps its rent, until nothing is owed.
  - Lucky cards' reserve locks and Draws are as before.
- **`pay_refund`, signed by whoever brings the USDC,** moves it from their account into the Vault and credits the customer's Balance. In practice the Pay Wallet signs; the owner can too. It never credits more than is pending.
- **The Vault's equation** becomes: Balances + open cards' money − outstanding advances + the reserve + Proceeds. The Monitor's solvency check follows it.

## What the server does

- **A Checkout is admitted when the float and the cap's room together cover it.** The free float is the Pay Wallet's USDC, less the pending refunds it owes and what Checkouts on their way are yet to pay. The cap's room is the daily repay cap, less what was repaid and advanced today. Past both, the Checkout waits uncharged as before, and the alert says the cap is why.
- **The advance and the payment are one transaction.** At the `pay` step, the server works out what the float can't pay of this invoice and sends `advance` for exactly that, with the transfer to Bitrefill, signed by the operator and the Pay Wallet (and the verifier, once named: ADR-0018).
  - An order Bitrefill refuses is never paid, so it needs no advance.
  - No crash can leave a Checkout advanced and unpaid.
  - A payment the program or the token program refuses moves nothing, the advance included. The Checkout waits as `restock`, as before.
  - It is saved signed before it's sent and resumed after a crash, like every payment, so nothing is ever advanced or paid twice.
- **One lock for every spend from the Pay Wallet.** Placing a Checkout, a payment with its advance, and paying a pending refund all run under the float's lock, from deciding until the transaction lands or fails. So two of them never count on the same USDC.
  - A payment uses the float first and advances the rest. The total advanced across Checkouts on their way is what they need beyond the float, and it fits in the cap's room their admission checked.
  - The lock is held across a send: seconds, or a minute if the chain stalls. Placements wait behind it.
- **Pending refunds come first.** A failed card's settlement pays its pending refund in the same transaction when the Pay Wallet holds the money beyond the refunds it already owes. Otherwise it waits on the chain, and the server pays pending refunds oldest first, every 10 seconds, as soon as the Pay Wallet's USDC covers one. That money can come from other settlements, an owner's top-up, or Bitrefill's refund. The admins hear when a refund becomes pending and when it is paid, and the Monitor alerts on one still owed after an hour.
- **Undelivered invoices are kept for follow-up.** For each paid invoice Bitrefill didn't deliver, the Admin panel lists the checkout, the customer, the invoice id, our payment's signature, when it landed, what it advanced, each card's price, and the customer's refund: paid at once, pending, or paid later, each with its transaction. An admin marks Bitrefill's refund received, with its transaction. The list also shows what Bitrefill's own invoice says (amended 2026-12-01, below).
  - **Amended 2026-11-29: the server finds Bitrefill's refund on the chain.** The owner takes it that Bitrefill refunds a failed invoice to the address that paid it, the Pay Wallet's USDC account. While a refund is owed, the Monitor reads that account's new transactions every 10 minutes. USDC arriving after our payment, of exactly what Bitrefill owes (the whole invoice when every card failed, else the failed cards' prices), is taken for that invoice's refund and recorded as the server's. Money from the Vault, and anything the Pay Wallet or the owner signed (a top-up), never counts. Each transfer settles one invoice, oldest first, and the invoice we paid at the sender's address goes first. One from an address we didn't pay is recorded as unsure, and the alert asks an admin to check it.
  - A refund still missing 3 days after we paid is said to the admins, then weekly, and the list shows it overdue. An admin can still mark a refund by hand, and can clear a wrong mark, the server's or their own. The server then never takes that transfer for that invoice again.
  - A refund of another amount isn't matched, unless Bitrefill says it refunded (below). Otherwise the reminder brings an admin to mark it by hand.
  - **Amended 2026-12-01: Bitrefill's invoice is read too.** This section said its lookup reports only an invoice's status and orders. It reports more: when the invoice was created, when Bitrefill saw and confirmed our payment, and when every card was delivered; the payment it saw (address, amount, the transactions it counted, whether it took it as partial); and each order's state, delivery time, refund, and a guest card's recipient.
    - The server keeps it per checkout, without emails. It's read with each delivery, and while a refund is owed, on the refund watch's 10-minute pass.
    - Once Bitrefill says the failed orders are refunded, a transfer of at least 80% of what's owed is taken for that refund, since Bitrefill may keep a fee. The shortfall is recorded and said. Without Bitrefill's word, only the exact amount counts, as before.
    - If Bitrefill says refunded and nothing matching reaches the Pay Wallet in a day, the admins hear once that it went elsewhere, to raise with Bitrefill naming the invoice. The weekly reminder goes on from there.
    - The admins hear once, each, when Bitrefill hasn't seen our payment 5 minutes after it landed, when it took a payment as partial, and when a guest's card is addressed to another email than the Checkout Email (naming neither).
    - The list shows Bitrefill's word: refunded yes, no or unknown, and whether it saw our payment. A purchase shows Bitrefill's times beside ours.
    - We have never seen a refunded order, so how Bitrefill writes its refund is unknown. A boolean, a number or a word is read, and the first value that isn't false is logged.

## Accounts

- **Layout 2** puts the Checkout's `advanced` and `refund_pending`, and Config's `advanced` and `refunds_pending`, in what were spare bytes.
  - An account layout 1 wrote reads them as 0, so live accounts need no migration and no resize. The Checkout's spare bytes are now used up, so its next field needs a bigger account. Checkouts live a day at most, so new ones can simply be made bigger.
  - Only a Checkout that advances is written as layout 2, so a rolled-back build refuses it rather than misread it. New Customers and Checkouts are still byte for byte what layout 1 wrote and keep its byte, so a rolled-back build goes on working on them. Config keeps its layout byte: an older build never acts on the totals and carries them through untouched.

## Rejected

- **Advancing before the order.** The advance would leave the Vault for orders Bitrefill then refuses, and the customer would be owed a refund for nothing.
- **Advancing as its own transaction before the payment.** A crash between the two would leave money advanced and unpaid, needing its own recovery.
- **Recording pending refunds on the Customer account.** One total per customer can't say which purchase it is for, and the Checkout already holds that purchase's money and cards.
- **A refund from the Vault, repaid by the Pay Wallet later.** It would pay one customer with others' money until then.

**Supersedes** ADR-0015's rejection of the program paying invoices from the Vault, for the shortfall only. The rest of ADR-0015's "Paying Bitrefill" stands. Accepted 2026-11-28. The program's change needs an in-place upgrade of each environment's program, extended first, before the server that uses it is deployed.
