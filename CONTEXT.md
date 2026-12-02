# Luckout

Luckout ("checkout, but lucky") is a voucher shop, run on NEAR with a Web App and a Telegram Agent, where customers buy at the current Bitrefill price or pay a little extra up front for Cashback, sometimes all of it. See `docs/adr/`, starting with ADR-0001 and ADR-0002.

## Language

**Voucher**:
A prepaid product with a stated monetary value that the customer selects and is guaranteed to receive after a completed purchase.
_Avoid_: Prize, winnings, item

**Face Value**:
The monetary denomination printed on or redeemable through a Voucher; it is descriptive and is not the basis for Lucky Buy percentages.
_Avoid_: Ticket price, stake

**Reference Price**:
The current Bitrefill price for the selected Voucher, expressed in USDC; Lucky Buy percentages are calculated from this amount rather than Face Value.
_Avoid_: Face value, retail price

**Purchase Quote**:
The terms of one purchase: Voucher, Reference Price, Game Version, and Maximum Price. It uses the customer's Default Mode unless they pick another for that purchase; a Standard Purchase has no Game Version or Maximum Price.
_Avoid_: Estimate, floating price

**Cart**:
Up to 15 Purchase Quotes a customer gathers and then confirms together, from the Web App or the Agent. Bitrefill's own cart holds 15, and so many cards are a Checkout Email's whole day.
_Avoid_: Basket, bundle

**Checkout**:
The cards a customer confirmed together: one for Buy, a whole Cart otherwise. The contract admits them in one call, all or none, and Bitrefill gets one invoice and one Base payment for them. Each card stays its own purchase, with its own Draw, refund and Reclaim, and a card that is slow or can't be delivered doesn't hold up the others (ADR-0013).
_Avoid_: Order (that's Bitrefill's), batch

**Balance**:
The customer's USDC held by the contract on their behalf; purchases debit it, Cashback and failed purchases credit it, and any unlocked amount can be withdrawn at any time.
_Avoid_: Wallet, account credit, house funds

**Activity**:
Every change to a customer's Balance, newest first, on the Wallet page: deposits, cards (a failed one with its refund on the same line), Cashback and withdrawals. What changed since they last opened it is summed up once at the top.
_Avoid_: History (that's the Purchases page), transactions, notifications

**Top-Up**:
Moving value from any supported chain into a customer's Balance through a NEAR Intents swap followed by a deposit. A token NEAR Intents doesn't take (ORE) first goes through a Jupiter swap, in a transaction the customer's own Solana wallet signs (ADR-0014).
_Avoid_: Payment, bridge

**Swap Token**:
A Solana token that NEAR Intents doesn't take (ORE today), paid for a Top-Up through one Jupiter swap that Luckout builds and the customer's own Solana wallet signs, in the app or by scanning the Top-Up's Solana Pay code (ADR-0014).
_Avoid_: Supported token (1Click takes those directly), deposit token

**Send-Back**:
Moving money that 1Click returned to a customer's Intents Account (a refund or a Top-Up's change) back to their own wallet, through a 1Click swap the server quotes and the customer signs.
_Avoid_: Withdrawal (that's from the Balance), refund

**Intents Account**:
A customer's own account in NEAR Intents, controlled only by their own key: a NEAR wallet's is its NEAR account, and an EVM or Solana wallet's is named after its EVM address or Solana key (in hex). An EVM or Solana wallet's Top-Ups pass through it and its withdrawals return to it, 1Click's refunds and change can land in it for any wallet, and Luckout moves money out of it only with the customer's signature.
_Avoid_: Deposit address, wallet, sub-account

**Agent**:
The Telegram chat bot that searches, quotes, and prepares purchases for a customer, who confirms each one with a tap; the only thing it saves is the Checkout Email the customer typed. Like the Web App, it can only buy through the server, whose NEAR key is restricted to the contract's purchase methods.
_Avoid_: Custodian, operator, wallet

**Web App**:
The browser storefront where a customer connects their NEAR, EVM or Solana wallet, tops up, sets Spending Limits, links Telegram, buys, watches Draws, and reads purchase history and Redemption Data.
_Avoid_: Dashboard, admin console

**Bitrefill Credit**:
Our USD store credit at Bitrefill. Retired on mainnet (ADR-0012): only local testnet still buys its free test cards with it.
_Avoid_: Float, balance (that's the customer's), wallet

**Refill**:
Topping up the Base Float: a NEAR Intents swap from the Treasury's USDC into the Base Wallet.
_Avoid_: Top-Up (that's the customer's), recharge

**Treasury**:
The server-held account that pays Refills. The contract lets it pull Proceeds only to itself, within a daily cap the owner sets, or not at all in manual mode.
_Avoid_: Hot wallet, float account

**Base Wallet**:
Our address on Base, derived from the Treasury through NEAR Chain Signatures, with no key of its own. Refills land here, and every card is paid from here.
_Avoid_: EVM wallet, hot wallet

**Base Float**:
The USDC in the Base Wallet that pays each card's Bitrefill invoice; kept between a floor and a ceiling at about a day of sales and topped up from the Treasury by Refills.
_Avoid_: Buffer, reserve (that's the Cashback Reserve)

**Pay Wallet**:
Our key on the server that holds a small USDC float and pays each Checkout's Bitrefill invoice on Solana; `settle` repays it from the Vault, within the owner's daily repay cap (ADR-0015).
_Avoid_: Hot wallet, treasury, float account

**Advance**:
The part of a Checkout's own money the program sends from the Vault to the Pay Wallet, in the same transaction as the invoice's payment, when the float can't pay all of it. Never more than its Pending cards' Reference Prices, and counted against the daily repay cap; delivered cards take their prices from it first (ADR-0016).
_Avoid_: Loan, credit, prepayment

**Pending Refund**:
The part of a failed or reclaimed card's Maximum Price that had been advanced and so already paid Bitrefill: recorded on its Checkout as owed to the customer, and paid into their Balance from the Pay Wallet as soon as it holds the money, before anything else it pays for (ADR-0016). The rest of the refund comes from the Vault at once.
_Avoid_: Refund owed, IOU, Cashback

**Verifier**:
A key off our VM, in a Cloudflare Worker, that must also sign every settle that confirms a card and every Advance while the owner has named one. It signs only once it has read for itself, from Bitrefill and the chain, that the Pay Wallet paid that Checkout's invoice and Bitrefill delivered its cards (ADR-0018).
_Avoid_: Oracle, auditor, co-signer service

**Checkout Email**:
The email a customer gives for their cards. Each guest order on Bitrefill carries it, so Bitrefill's limits (15 orders a day, $500 a day, $1,000 a month) count per customer, and Luckout counts them per card over the last 24 hours and 30 days; Bitrefill emails each card's code and receipt there, and Bitrefill can reach them about a bad code. A throwaway one is fine.
_Avoid_: Login, account email

**Bitrefill Connection**:
A customer's own Bitrefill account, logged in from our site, that their cards are then bought on, under its limits instead of a guest's. We still pay for every card from the Base Wallet. While it lasts, buying needs no Checkout Email.
_Avoid_: Linked account, Bitrefill login (that's the act of connecting)

**Relayer**:
The server's NEAR account that sends a customer's own wallet-signed calls (deposits, withdrawals, settings, Reclaims, Draw reruns, Send-Backs, and an EVM or Solana wallet's signed NEAR Intents payloads) and pays their network fee, within a number of free actions in any 24 hours, so customers need no NEAR; it can only send what the customer signed.
_Avoid_: Paymaster, gas station, sponsor

**Spending Limit**:
A per-purchase or per-day cap the customer sets on their own Balance, enforced by the contract on every purchase, whoever submits it. New accounts start at $200 a purchase and $1,000 a day. Either can be set to No limit, which leaves only the Balance.
_Avoid_: Admission Policy, allowance

**Standard Purchase**:
The Normal mode: the customer buys a Voucher at exactly Reference Price, with no Draw and no fee.
_Avoid_: Safe bet, fee-bearing purchase

**Lucky Buy**:
A purchase in which the customer pays a bounded Maximum Price for a guaranteed Voucher and a Draw determines the Cashback, which always leaves the price below Reference Price when there is any.
_Avoid_: Spin, gamble, lottery ticket

**Voucher Guarantee**:
The promise that every successfully completed Lucky Buy delivers the exact Voucher the customer selected, regardless of the Draw outcome.
_Avoid_: Principal protection, no-loss guarantee

**Use-By Date**:
The expiry date of the most recently bought card of that Voucher in the last 60 days, shown on the Voucher's page and on the Agent's Buy line as a guide, since cards come in batches; it is not a promise for the next card. On a delivered card, "Use it by" is that card's own date.
_Avoid_: Expiry guarantee, validity

**Redemption Data**:
The private code, PIN, link, or instructions needed to use a Voucher. It is shown only to the customer in the Web App, sent in their private Telegram chat, and emailed by Bitrefill to their Checkout Email; it never appears in public.
_Avoid_: Voucher, public metadata, onchain token

**Used**:
A delivered card the customer has marked as used, to tell it from the ones they haven't. It's only their own note: it changes nothing about money, the Draw, Cashback or Reclaim, its Redemption Data stays shown, and they can mark it unused again.
_Avoid_: Redeemed (we can't know that), archived, spent

**Game Version**:
An immutable table of Cashback slabs and probabilities that a customer accepts before a Lucky Buy, stored onchain as Final Price percentages. The live versions are Lite (+10%), Classic (+20%), and Jackpot (+50%); all share the same Target Gross Margin and differ only in how much extra is paid up front and how often and how big the Cashback is.
_Avoid_: Live odds, mutable configuration, difficulty

**Default Mode**:
The mode, Normal or one of the Game Versions, that a customer chooses once and every purchase uses unless they pick another for that purchase.
_Avoid_: Recommended mode, auto mode

**Maximum Price**:
The greatest Final Price a customer can pay for a Lucky Buy, equal to Reference Price plus its Game Version's premium (10%, 20%, or 50%) on the Lucky Amount.
_Avoid_: Bet size, maximum loss

**Risk Premium**:
The difference between a Lucky Buy's Maximum Price and its Reference Price; it is charged only on the Lucky Amount.
_Avoid_: Entry fee, wager

**Draw**:
The random event that determines a Lucky Buy's Cashback. The step that confirms delivery asks MagicBlock's VRF for a value, which arrives about a second later with a proof MagicBlock's program checks on Solana; the program stores it and the Draw reads it once (ADR-0017). It never changes the selected Voucher or whether the customer receives it, and nothing can undo the confirmation once the value is asked for.
_Avoid_: Bet result, spin result, reveal animation

**Cashback**:
Money credited automatically to the customer's Balance from a Lucky Buy's Draw, as a share of what they paid in 10% slabs (100% is free). Any Cashback leaves the Final Price below Reference Price.
_Avoid_: Refund (in anything customers read), yield, token reward, partial cashback

**Final Price**:
The Maximum Price minus the Cashback.
_Avoid_: Loss, swap output

**Reference Discount**:
The amount by which a Lucky Buy's Final Price falls below its Reference Price. No Game Version may pay Cashback that still leaves the price above Reference Price.
_Avoid_: Refund, prize, winnings

**Target Gross Margin**:
The long-run expected amount above Reference Price, before operating costs, across many Draws: exactly 5.6% for every Game Version and purchase size. It is the only revenue.
_Avoid_: House edge, guaranteed profit, per-order fee, top-up fee

**Failed Purchase**:
A purchase the operator marks as undeliverable; the full amount debited returns to the customer's Balance with no Draw, at once, except any part that is a Pending Refund.
_Avoid_: Cancellation, Draw loss

**Reclaim**:
The customer's right to recover the full amount debited for a purchase the operator has neither confirmed nor failed within 24 hours; any part of it that had been advanced follows as a Pending Refund.
_Avoid_: Cancellation, chargeback

**Cashback Reserve**:
The operator-funded pool in the contract that backs Lucky Buy Cashback; the portion locked for accepted purchases forms Locked Draw Liabilities and the rest is Free Reserve.
_Avoid_: Refund Reserve, liquidity pool, treasury

**Locked Draw Liability**:
The Free Reserve held for one accepted Lucky Buy: its largest possible Reference Discount, which is the part of its largest Cashback not already covered by its own Risk Premium. It is taken when the contract admits the purchase and held until its Draw runs, or until the purchase is failed or reclaimed: from about a minute to most of a day (ADR-0002).
_Avoid_: Free Reserve, operator funds

**Free Reserve**:
Cashback Reserve not locked against an accepted Lucky Buy; the operator may withdraw it, which reduces capacity for new Lucky Buys.
_Avoid_: Protocol revenue, customer funds

**Cashback Cap**:
The most Cashback one Lucky Buy can pay: the lower of a fixed amount and a share of Free Reserve at admission, both set by the owner. The fixed amount may be off; the share is required and at most 50%, so one Lucky Buy never takes most of the reserve. It never limits purchase size, only the Lucky Amount, and never changes an accepted purchase.
_Avoid_: Discount Cap (its share once limited the Reference Discount instead), prize limit, purchase cap

**Lucky Amount**:
The part of a Lucky Buy's Reference Price that its Game Version applies to: the whole price, or less when the full price's largest Cashback would exceed the Cashback Cap or its Reserve Lock would exceed Free Reserve. The Risk Premium is charged only on this part, and the rest is bought at Reference Price.
_Avoid_: Stake, bet size

**Draw Proof**:
The public record of one Draw: the transaction that finished it, our request to MagicBlock and its VRF input, MagicBlock's answering transaction with the output and proof its program checked, the stored value, the card and its Game Version. From it anyone can recompute the Cashback in their browser.
_Avoid_: Receipt, audit log

**Live Average**:
The public, running average Final Price of all settled Lucky Buys, shown beside the promised 105.6% of Reference Price.
_Avoid_: House edge, RTP

**Running Total**:
A customer's total Reference Discounts minus their total Risk Premiums paid, shown as how far ahead or behind they are overall.
_Avoid_: Profit, winnings

**Win Card**:
A shareable image of a Lucky Buy that ended below Reference Price, linking to its Draw Proof and never showing Redemption Data.
_Avoid_: Receipt, ticket

**Autopilot**:
A customer-defined recurring purchase, such as a weekday lunch voucher, that the Agent executes without asking each time, always within Spending Limits.
_Avoid_: Subscription, standing order
