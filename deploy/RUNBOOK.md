# Runbook

What to do when something goes wrong on Luckout on Solana (ADR-0015). Keys, settings and deploys are in [README.md](README.md).

Start at the Admin panel (`/admin`, for the Privy wallets in `ADMIN_ACCOUNTS`). It reads the program live. **Overview** lists what needs you, worst first: a Vault short of what it owes, refunds Bitrefill owes past due, a key under its alert line, limits at 80%. Under that are the purchases that need attention, oldest first, each with **Retry now** where going again is safe, or **Manual check**, which links here. **Stop sales** sits at the top of Overview. **Money** has the reserve and Proceeds, our two keys, the daily repay cap with the advances outstanding and the refunds the Pay Wallet owes, our paying address against Bitrefill's limits, and the invoices we paid that Bitrefill didn't deliver. **Settings** has the Bitrefill logins, the program's keys, and a danger zone (operator, Pay Wallet, ownership, upgrade). **Stop sales** and **Retry now** need no wallet. Owner actions (pause, reserve, Proceeds, caps, operator, Pay Wallet, ownership) build a transaction for the owner's wallet to sign. So does **Fund** on the fee payer's and the Pay Wallet's cards: it sends from the owner's wallet to the key, so nobody pastes an address. Its **Another wallet** tab shows the key's address and QR, to send from any other wallet. **Withdraw** on those cards needs no wallet: the server sends it to the owner's wallet (SOL) or USDC account. Its **Another wallet** tab sends to any other wallet, but only after the owner's wallet signs a text naming the amount, both addresses and the program. The server checks that signature against the program's owner, sends it once, within 10 minutes, and refuses token accounts. The fee payer keeps 0.01 SOL for its own fees; the Pay Wallet keeps the refunds it owes and what checkouts on their way still need. **Change**, next to each card's alert line, moves where it counts as low, for the card and the alert (any admin; production starts at 0.5 SOL and $100).

Alerts reach the admin chat as `⚠️ Luckout [mainnet FM2m]: …`, naming the cluster and the start of the program's address: `FM2m` is staging, `GCeZ` production. The same alert is sent at most once an hour.

Logs, as the site user: `pm2 logs luckout-api --lines 200`. A checkout that stopped for now logs `checkout <id> paused: <why>`. A Monitor check that couldn't run logs `monitor: the <name> check failed`; the other checks still alert. Each RPC read is tried 3 times on a network failure, a timeout or an RPC error 5xx before it fails, and its message ends with why, such as `fetch failed (UND_ERR_CONNECT_TIMEOUT)` or `fetch failed (ECONNRESET)`.

## Which checkout runs where

- **Mainnet (staging and production): guest checkout** (ADR-0012). Each Checkout is one Bitrefill invoice, placed with the customer's Checkout Email, or on their own Bitrefill account once they've connected it. The Pay Wallet pays it in USDC on Solana (`usdc_solana`) at the step `pay`. When its float can't pay the whole invoice, the same transaction first advances the rest from that checkout's own money in the Vault (ADR-0016). `settle` takes delivered cards' prices from the advance first and repays the Pay Wallet the rest from the Vault. Advances and repayments together stay under the owner's daily repay cap. A mainnet server doesn't start without a guest client.
- **Devnet (and a local validator):** only Bitrefill's test cards (ids starting `test-`), bought with our own Bitrefill account's key. They're free: there's no `pay` step, and the Pay Wallet pays nothing for them.

A checkout's steps (`checkouts.step`): `waiting` (only while the float and the repay cap's room together are short) → `admit` → `ordering` → `pay` → `delivery` → `settle` → `draw` → `done`. It ends `rejected`, uncharged, if the program refuses the admission or it's cancelled while waiting. `restock` is a charged checkout waiting for the float. Its cards (`purchases.step`) share its step until `delivery`, then go on alone: `confirm` or `fail`, then `drawing` (Lucky cards waiting for MagicBlock's answer, about a second), then `settled` or `failed`.

Every step is saved before its side effect, and every transaction is saved signed before it's sent, so a restart resumes it rather than signing twice. The reconciler resumes open checkouts every 30 seconds, each with its own backoff. After 12 tries (about six hours) it gives up:

- a guest checkout still at `ordering`, with nothing paid, is refunded in full;
- a Draw keeps waiting;
- anything else goes `stuck`, with an alert.

## A purchase is stuck

The Monitor checks every 10 minutes and alerts `N purchase(s) stuck; see deploy/RUNBOOK.md` and `N purchase(s) still unfinished after 15 minutes`. The customer is told their card needs a manual check, and that they can Reclaim it 24 hours after buying.

**Find it** as the site user: `ssh luckout-staging-api-milesvm` (staging) or `ssh luckout-milesvm` (production). The role and database are the ones in the site's `DATABASE_URL`; staging's are `luckout_staging` and `luckout_staging_solana`.

```sh
psql -h 127.0.0.1 -U <role> <db> -c "SELECT p.id, p.checkout_id, p.position, p.step, c.step AS checkout_step, p.error, p.account_id, c.address, c.invoice_id, c.admit_tx->>'signature' AS admit, c.pay_tx->>'signature' AS payment, c.settle_tx->>'signature' AS settle, c.attempts, p.created_at FROM purchases p JOIN checkouts c ON c.id = p.checkout_id WHERE p.step NOT IN ('settled', 'failed', 'rejected') ORDER BY p.created_at"
```

- `address` is the Checkout account.
- `position` is the card's place in it.
- `account_id` is the customer's Privy wallet, which is also their Deposit Address.
- Admin → Purchases shows each purchase's invoice, payment and transactions, with Solana Explorer links.

**Check the chain and Bitrefill before changing anything.**

- **A transaction** (`admit`, `payment`, `settle`): look it up on `https://explorer.solana.com/tx/<signature>`, or with `solana confirm -v <signature> --url "$RPC"` where the Solana CLI is installed.
  - Success: it landed.
  - Failed: it ran, was refused, and moved nothing.
  - Not found: it hasn't landed. Once its blockhash has expired (a minute or two after signing), it never will.
- **The cards**, read from the Checkout account, as the site user:
  ```sh
  cd ~/htdocs/<site>/apps/server && node --env-file=../../.env --input-type=module -e '
  import { Connection, PublicKey } from "@solana/web3.js"
  import { decodeAccount } from "./src/Program.ts"
  const a = await new Connection(process.env.SOLANA_RPC_URL).getAccountInfo(new PublicKey(process.argv[1]))
  console.log(a ? JSON.stringify(decodeAccount("Checkout", a.data), (_, v) => (typeof v === "bigint" ? String(v) : v), 1) : "closed")' <address>
  ```
  Each card's `status.kind` is one of:
  - `Pending`: open. The customer can Reclaim it 24 hours after the account's `created_at`.
  - `Drawing`: delivered, with its Draw waiting for MagicBlock. Its round's account (`randomness`, at the Checkout and the card's `round`) holds the answer once it's in (`filled`).
  - `Delivered`, `Failed` or `Reclaimed`.

  `closed` means every card ended and the account closed. Its transactions (`https://explorer.solana.com/address/<address>`) show how.
- **Bitrefill:** guest orders aren't in our Bitrefill account. Bitrefill support can look one up from the invoice id and the payment's signature. Bitrefill also emails each guest card's code to its Checkout Email.

A `Gave up after 12 attempts at <step>: …` error, and the alert `checkout <id> stuck after 12 attempts at <step>: …`, end with why the last try failed. Every try's cause is in the logs, as `checkout <id> paused: …`.

| Error or step                                                                                                                                               | Means                                                                                                                                                                                                                  | Do                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Gave up after 12 attempts at delivery: …`                                                                                                                  | We paid the invoice, and Bitrefill hasn't delivered in about six hours.                                                                                                                                                | **Retry now**. It asks Bitrefill only about that invoice, and refunds the customer itself if Bitrefill says a card failed. Still nothing: ask Bitrefill support, with the invoice id and the payment's signature. Never set `fail`: the invoice is paid.                                                                                                                                                                                                                                 |
| `Gave up … at confirm: …` or `at fail: …`                                                                                                                   | `settle` kept failing: the RPC, or the fee payer out of SOL.                                                                                                                                                           | Fix the cause, then **Retry now**. The program closes a card only once.                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `Gave up … at admit: …`                                                                                                                                     | The admission kept failing: the RPC, or the fee payer.                                                                                                                                                                 | Fix the cause, then **Retry now**. The server looks up the saved `admit` transaction first and goes on from it if it landed; it signs a new one only after the old one's blockhash has expired unlanded, so it can't charge twice. One admitted over an hour after it was placed is refunded in full at the next step.                                                                                                                                                                   |
| `Gave up … at pay: …`                                                                                                                                       | Paying the invoice kept failing.                                                                                                                                                                                       | Fix the cause, then **Retry now**. The server checks the saved payment first: if it landed, the checkout goes on to `delivery`. If it never landed, the server pays again only within 50 minutes of the invoice; past that it asks Bitrefill for a fresh invoice, or refunds the customer in full once the checkout is over an hour old. It never pays one invoice twice.                                                                                                                |
| `failing it was refused, delivered onchain: …`, with the alert `purchase … is delivered onchain but we tried to fail it`                                    | Bitrefill said the card failed, but the program has it Delivered: the customer paid and has no code.                                                                                                                   | Ask Bitrefill support about the card. Delivered after all: get the code to the customer, and set the card `settled`. Not delivered: send its price in USDC to the customer's Deposit Address (`account_id`), which the sweep moves into their Balance, and set the card `failed`.                                                                                                                                                                                                        |
| Card `drawing`, checkout `draw`, with the alert `… have a Draw still unfinished after 10 minutes` or `… a Draw is still unfinished after 12 tries`          | MagicBlock hasn't answered (it takes about a second), or finishing it or asking again keeps failing (the RPC, the fee payer). The card is delivered and its code shown; only its Cashback waits.                       | Check the fee payer and the RPC. The server keeps finishing it and never gives up. Two minutes after a request MagicBlock no longer answers it: the server clears it from MagicBlock's queue and asks again (`MagicBlock never answered round N; asked again`). Many of those at once: check MagicBlock's status, and whether their queue `Cuj97ggr…` is paused. A paused or closed queue stops every Lucky settle until a new build names another (ADR-0017). Anyone may finish a Draw. |
| `waiting`; or `restock`, `The payment failed, so nothing was paid: …`                                                                                       | The float and the repay cap can't cover the checkout yet (uncharged), or its payment was refused, usually because the cap filled up or the float ran short (charged). The advance in that payment was refused with it. | See [A short Pay Wallet float](#a-short-pay-wallet-float).                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Alert `Bitrefill didn't deliver … on paid invoice …; payment …. The server watches the Pay Wallet for Bitrefill's refund and says when it arrives.`         | We paid, and Bitrefill ended the order without a card. The customer gets the full amount back: from the Vault, except any part the payment had advanced, which the Pay Wallet owes them.                               | Nothing yet. See [A card Bitrefill didn't deliver](#a-card-bitrefill-didnt-deliver).                                                                                                                                                                                                                                                                                                                                                                                                     |
| Alert `checkout …: invoice …: Bitrefill hasn't seen our payment <signature>, N minutes after it landed. …`                                                  | Our payment landed, but the invoice still doesn't list it 5 minutes on. Said once.                                                                                                                                     | Open the transaction: it should send the invoice's amount to its address. Then ask Bitrefill support, with the invoice id and the signature. The card waits at `delivery` meanwhile.                                                                                                                                                                                                                                                                                                     |
| Alert `checkout …: invoice …: Bitrefill took our payment as partial. …`                                                                                     | Bitrefill flagged our payment as short of the invoice. We pay the exact amount it asks, so this shouldn't happen. Said once.                                                                                           | Compare the payment with the invoice's amount, then ask Bitrefill support, with the invoice id.                                                                                                                                                                                                                                                                                                                                                                                          |
| Alert `checkout …: invoice …: a card is addressed to another email than the checkout's. …`                                                                  | A guest card's gift goes to an email other than the Checkout Email it was ordered for. The alert names neither. Said once.                                                                                             | Ask Bitrefill support, with the invoice id. The customer can still see the code in the app.                                                                                                                                                                                                                                                                                                                                                                                              |
| Alert `Bitrefill matched … to an order another card of it already has …`                                                                                    | Bitrefill listed one order for two cards of a checkout. The second waits at `delivery`, so no code goes to two cards.                                                                                                  | If it lasts, compare the invoice's orders with Bitrefill support.                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Alert `Bitrefill delivered … with no code or link we recognise …`                                                                                           | The card was delivered, but nothing in what Bitrefill sent looks like a code.                                                                                                                                          | Check the card with Bitrefill support before the customer has to ask.                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `Bitrefill refused: …` (card `failed`)                                                                                                                      | Bitrefill wouldn't take the order. Nothing was paid, and the customer was refunded in full. A guest gets 15 cards a day, $500 a day and $1,000 a month per Checkout Email; the shop and the bot check these first.     | Read the reason. A customer at the guest limits can connect their own Bitrefill account.                                                                                                                                                                                                                                                                                                                                                                                                 |
| `Bitrefill's invoice … costs $X, more than the admitted $Y`                                                                                                 | Bitrefill priced the invoice above what the customer was charged, so we didn't pay it. Refunded in full.                                                                                                               | Nothing. If it repeats for one card, its price is moving: check the card in the shop.                                                                                                                                                                                                                                                                                                                                                                                                    |
| `We couldn't order this card from Bitrefill`, with the alert `… couldn't be ordered from Bitrefill in 12 attempts (nothing was paid); refunding it in full` | Placing the order failed for about six hours: Bitrefill down or rate limiting us, or our guest login refused. Refunded in full.                                                                                        | Find the cause in the logs before more checkouts hit it.                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `We couldn't order and pay for this card in time`, with the alert `… couldn't be ordered and paid for in time; refunding it in full`                        | Charged over an hour ago and still unpaid. Refunded in full, well before the customer could Reclaim.                                                                                                                   | Same.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `Bitrefill order outcome unknown; check the Bitrefill account` (devnet only)                                                                                | The server restarted while ordering a test card on our account.                                                                                                                                                        | Find the order in our Bitrefill account. Delivered: set `invoice_id` on the checkout and its cards, then restart at `delivery`. No order: set the cards to `fail` and the checkout to `settle`.                                                                                                                                                                                                                                                                                          |

**Restart a purchase** only at the step it gave up at (its error says which). Move its checkout and cards together, with the backoff cleared, in one transaction. **Retry now** does this for `admit`, `pay`, `delivery`, `confirm` and `fail`. By hand, for `delivery`:

```sql
-- The server runs checkouts, not cards: move the checkout and its cards together, in one transaction, or nothing resumes.
-- For admit or pay, put that step in both statements instead of 'delivery'. For confirm or fail, use Retry now.
BEGIN;
UPDATE purchases SET step = 'delivery', error = NULL, updated_at = now()
  WHERE checkout_id = '<checkout_id>' AND step = 'stuck';
UPDATE checkouts SET step = 'delivery', error = NULL, attempts = 0, next_attempt_at = now(), updated_at = now() - interval '1 minute'
  WHERE id = '<checkout_id>' AND step = 'stuck';
COMMIT;
```

The rules for setting a step by hand:

- Never set `waiting`, `ordering` or `restock`: those can charge, order or pay again.
- Never move a checkout back to a step it has already passed.
- Never set `fail` while the checkout has a payment that landed or could still land. The customer would be refunded for a card that still arrives.

A stuck card that the customer reclaims, or that is failed onchain, is closed by the server within 5 minutes.

## A card Bitrefill didn't deliver

We paid the invoice and Bitrefill didn't deliver a card. Admin → Paying Bitrefill → **Paid, not delivered** lists each such invoice, those still waiting for Bitrefill's refund first: the customer, the invoice id, our payment's signature, when it landed, what the payment advanced, each card's price (what Bitrefill owes us), where each customer's refund is, and Bitrefill's refund (**Bitrefill owes $X**, **Refund overdue**, **Refund found, check it** or **Refund received**).

**The customer's refund** is the program's, and needs nothing from you unless the Pay Wallet stays short (ADR-0016):

- **Refunded at once:** the Vault still held the card's money, or the Pay Wallet paid the advanced part in the same settlement.
- **Owed from the Pay Wallet:** the part that had been advanced was already paid to Bitrefill. The program records it on the Checkout account (`refund_pending`, totalled on Config as `refunds_pending`) and keeps the account open. The customer sees **Refund on its way**. Alert: `checkout <id>: $X of a failed card's refund had been advanced, and the Pay Wallet can't pay it yet. …`.
- **Paid later:** the server pays pending refunds before anything else the float pays for, oldest first, every 10 seconds, as soon as the Pay Wallet's USDC covers one. Alert: `checkout <id>: its pending refund of $X is paid: <signature>`, and the customer hears in Telegram. If it was paid some other way (the owner below), the alert says `though not by the server; check who paid it`.
- **Still owed after an hour:** the Monitor alerts `N failed card(s) still wait over an hour for their refund from the Pay Wallet; …`. Top up the Pay Wallet (below) or get Bitrefill's refund in; the next pass pays it.
- **The owner can pay one directly** from any USDC account it controls, with the program's `pay_refund` (the Pay Wallet's key isn't needed). It never takes more than is pending.

**Bitrefill's refund to the Pay Wallet.** We take it that Bitrefill refunds a failed invoice to the address that paid it, the Pay Wallet's USDC account. The server looks for it by itself on the Monitor's 10-minute pass, only while a refund is owed, reading only the Pay Wallet's transactions since its last look. On the same pass it reads the invoice from Bitrefill, and the list shows what Bitrefill says: **refunded** yes, no or unknown, and whether it **saw our payment**.

- **What counts as the refund:** USDC that reached the Pay Wallet after our payment, of exactly what Bitrefill owes: the whole invoice when every card failed, else the failed cards' prices. Money from the Vault (`settle`'s repayments, advances) and anything the Pay Wallet signed never count. Each transfer settles one invoice, oldest first. Among invoices owed the same amount, the one we paid at the sender's address takes it.
- **Short, once Bitrefill says it refunded:** a transfer of at least 80% of what's owed is taken too, when no invoice is owed exactly that. Bitrefill may keep a fee. The alert adds `($X short of the $Y owed: Bitrefill says it refunded, so the rest is taken as its fee)`, and the list shows the shortfall. Nothing to do, unless the fee looks wrong.
- **Found, from the address we paid:** alert `Bitrefill's refund for invoice … (checkout …) reached the Pay Wallet: $X from the address we paid, in <signature>. Recorded; nothing to do.` The list says **Refund received**, found by the server.
- **Found, from another address:** alert `Bitrefill's refund for invoice … looks like it reached the Pay Wallet: $X in <signature>, but from <address>, not the address we paid. …`. The list says **Refund found, check it**. Open the transaction. If it isn't Bitrefill's (say, someone sent the Pay Wallet the same amount), press **Not the refund? Clear it**. The server never takes that transfer for that invoice again, and the invoice waits for its refund once more.
- **Bitrefill says refunded, nothing here a day later:** alert `Bitrefill says it refunded invoice … (checkout …), but nothing matching has reached the Pay Wallet in a day: …. The refund went somewhere else: …`, said once, then weekly. Ask Bitrefill support where it went, with the invoice id and our payment's signature, and ask for it in USDC on Solana to the Pay Wallet's own address, as below.
- **Not found 3 days after we paid:** alert `Bitrefill's refund for invoice … (checkout …) hasn't reached the Pay Wallet 3 days after we paid: $X, our payment <signature>. Ask Bitrefill support for it …`, said again each week while it lasts. The list says **Refund overdue**.
  1. Write to Bitrefill support with the invoice id and our payment's signature, both in the alert and the list, and ask for the refund in USDC on Solana to the Pay Wallet's own address (Admin → Paying Bitrefill → Pay Wallet float, "Send USDC on Solana to"), never to its USDC account.
  2. A refund of exactly what's owed is found on the next pass, and so is one at least 80% of it once Bitrefill says it refunded. Any other amount isn't: find its transaction on the Pay Wallet's address (`https://explorer.solana.com/address/<Pay Wallet>`), press **Mark Bitrefill's refund received** and paste its signature. It only records it, with your name: no money moves. The admin chat gets `<you> marked Bitrefill's refund for invoice … received: …`.
- **A wrong mark,** the server's or an admin's, goes with **Not the refund? Clear it**. The admin chat gets `<you> cleared the refund mark on invoice … (checkout …): <signature> isn't Bitrefill's refund for it`.
- While the RPC is down the watch logs `monitor: the refund check failed …` and catches up on the next pass. The 3-day reminder reads only our database, so it still comes.

Any pending refund is paid on the next pass after the money lands, before anything else.

## The verifier refused, or doesn't answer

While the owner has named a verifier (ADR-0018), every settlement that confirms a card, and every payment that advances, waits for its signature.

- **It refused:** the Worker's own alert, `⛔ Luckout verifier [...]: refused to sign a settle for Checkout <address> (invoice <id>): <reason>`, and the server's, `checkout <id>: the verifier refused its settlement (<reason>), so nothing was repaid. …`. The cards are `stuck` with `The verifier refused at confirm: …`. Check the invoice with Bitrefill and the payment on Solana Explorer: the payment must come from the Pay Wallet, name the Checkout, and pay at least what its delivered cards cost. If something is wrong, it's a break-in or a bug: pause the program and look before anything else. If the refusal is wrong, the owner removes the verifier in the Admin panel, you press **Retry now**, and once it has settled the owner names the verifier again.
- **It refused an advance:** `checkout <id>: the verifier refused its payment's advance (<reason>), so nothing was paid; refunding it in full`. Nothing left the Pay Wallet or the Vault, and the customer has the full amount back. Look as above.
- **It doesn't answer:** the checkout waits at `settle`, its error `the verifier didn't answer…` or `the verifier answered HTTP 503: <why>`, and the server tries again with the reconciler's backoff. Customers already see their codes. After 10 minutes the Monitor alerts `N checkout(s) have waited over 10 minutes to settle, …`. Look at `pnpm dlx wrangler@4.162.0 tail --env <environment>` in `apps/verifier`: Bitrefill's login (the Worker renews its client itself, and says so in the admins' chat when it can't), the RPC, or Cloudflare. If it can't be fixed soon, the owner removes the verifier: the waiting settlements go through on the next try.

## The customer reclaimed after we delivered

The alert `purchase <id> was delivered but closed onchain as Reclaimed; its voucher cost is ours` means we had the card's code, but the customer reclaimed it first: `settle` found it already reclaimed, or it was stuck (say, at `confirm`) and the server closed it as `failed` with the error `Reclaimed`. The customer has both the code and their money back, and the card's price is our loss. Nothing to fix in the database. It can only happen to a card left unconfirmed for 24 hours. To list them:

```sh
psql -h 127.0.0.1 -U <role> <db> -c "SELECT id, account_id, voucher_name, package_value, reference_price FROM purchases WHERE step = 'failed' AND error = 'Reclaimed' AND redemption IS NOT NULL"
```

## Low SOL, or a short Pay Wallet float

Each alert below comes when a balance drops under its line, then once a day while it stays there. A restart doesn't repeat it. Staging's lines are a fraction of production's (`GAS_ALERT_PERCENT`).

- **`the fee payer <address> has under 0.5 SOL left; every purchase, deposit and Draw stops when it runs out`.**
  - The fee payer pays every transaction's fee, the rent of customers', Checkout and Randomness accounts, and MagicBlock's 0.0005 SOL fee for each Draw's request. A Checkout's rent comes back when it closes, and a Randomness account's (0.0016 SOL) when its Draws finish, about a second after the request.
  - **Do:** send SOL to its address from any wallet (Admin → Paying Bitrefill → Fee payer).
  - Until then, admissions, payments, settlements, Draws and deposits all fail, and so do customers' withdrawals, settings and Reclaims.
  - Checkouts that gave up meanwhile are `stuck`: **Retry now**, or restart them as above.
  - The operator and the Pay Wallet need no SOL of their own: the fee payer pays their fees too.
- **`the Pay Wallet's float is down to X USDC; checkouts advance what it lacks from their own money until the repay cap fills, then wait`** (under 100 USDC on production). Top it up as below.
- **`today's repayments and advances to the Pay Wallet reached X of the Y USDC daily cap; raise it in the admin panel`** (at 80% of the cap). Past the cap, `settle` puts delivered cards' prices into Proceeds instead of the float, so the float runs down, and no payment can advance what the float lacks. **Do:** the owner raises it (Admin → Repaid and advanced today → Change the cap). Keep it at about twice the busiest day.

### A short Pay Wallet float

The Pay Wallet pays each checkout's invoice, and `settle` repays it. A checkout bigger than the float is still bought at once: its payment advances what the float lacks from the checkout's own money in the Vault, in the same transaction (ADR-0016). So a checkout goes to `waiting` only when the float and today's room in the repay cap together can't cover it. The float it can use is the Pay Wallet's USDC, less the refunds it owes customers and what checkouts at `admit`, `ordering` or `pay` are yet to pay. The cap's room is the daily repay cap less what was repaid and advanced today.

- **`checkout <id> waits, uncharged: the Pay Wallet's float is $X short of its $Y, and today's repay cap has room to advance only $Z of that. Raise the repay cap or top up the Pay Wallet, or it's cancelled after 60 minutes.`** Nothing is charged.
  - The checkout goes ahead by itself within 10 seconds of the float and the cap covering it.
  - The customer can cancel it meanwhile.
  - After 60 minutes it's cancelled, uncharged.
  - Each customer can have one waiting checkout at a time.
- **`checkout <id>: its payment to Bitrefill failed (…); it waits, charged, until the Pay Wallet's float and today's repay cap cover it`.** The checkout is at `restock`: charged, but nothing was paid or advanced. The reason is the program's, often `Today's repay cap has no room for this advance` (the cap filled up after it was admitted) or `New purchases are paused`.
  - Once the float and the cap cover it, it is ordered again with a fresh invoice.
  - If that doesn't happen within 60 minutes of placing it, it's refunded in full.

**Top it up**, in any of these ways. Pending refunds are paid first, then waiting checkouts go ahead on their own.

- **From Proceeds (owner):** Admin → Proceeds → Withdraw, to "the Pay Wallet, as float".
- **Raise the daily repay cap (owner),** if the repay alert fired or the waiting alert names the cap.
- **Send USDC on Solana** to the Pay Wallet's own address, from any wallet or exchange: Admin → Paying Bitrefill → Pay Wallet float shows it under "Send USDC on Solana to" (and `deploy/README.md`, Environments, lists it). Never to its USDC account, which the panel shows below it only as a detail.

While sales are stopped or the program is paused, waiting checkouts keep their place, but their 60 minutes keep running.

## A deposit didn't reach the Balance

The server moves USDC from each Deposit Address into its customer's Balance (`deposit_for`):

- in a sweep every two minutes;
- within seconds on Alchemy's webhook, if it's set up (`ALCHEMY_WEBHOOK_ID`, `ALCHEMY_WEBHOOK_SIGNING_KEY` and `ALCHEMY_AUTH_TOKEN`). The sweep adds each newly approved Deposit Address's USDC account to it. When Alchemy refuses, the log says `the deposit webhook couldn't watch …` and the next sweep tries again. Until then, those deposits wait for the two-minute sweep.

Less than 1 USDC waits until more arrives. Only customers in `known_accounts` (everyone who has signed in) are swept.

- **No approval yet:** the customer hasn't made the one-time approval. The Wallet page asks for it.
- **Another app's approval replaced ours** (alert `another app's approval replaced ours at <wallet>'s Deposit Address: …`): what arrives stays at the address. The customer is told once in Telegram, if linked, to approve again in Wallet. To find them: `SELECT account_id, approval_lost_at FROM known_accounts WHERE approval_lost_at IS NOT NULL`.
- **The sweep fails:** the log says `deposit for <wallet> failed: …` or `deposit sweep failed`. Usually the fee payer or the RPC. After three failures in a row for one wallet, the alert `deposits for <wallet> keep failing, …` comes, then hourly while it lasts.
- **USDT** isn't swept. The customer taps to swap it in, in Wallet.

## Stopping purchases

- **Something looks wrong: Admin → Stop sales.**
  - Any admin can, with no wallet.
  - No new purchase starts, from the web or the bot. The web shows a "paused for a few minutes" banner.
  - Checkouts already on their way finish. Waiting ones keep their place.
  - Deposits, withdrawals and Reclaims keep working.
  - **Restart sales** undoes it.
- **The hard stop: Admin → Pause the program**, signed in the owner's wallet, or the guardian's pause from the operator's Mac when the owner can't be reached: `RPC_URL="$RPC" PROGRAM_ID=<program> GUARDIAN_KEY=~/.luckout/solana-<environment>-guardian.json node apps/server/scripts/solana-pause.ts`.
  - The program refuses every new Checkout, whoever sends it. One the server hadn't admitted yet ends `rejected` (`New purchases are paused`), uncharged.
  - Checkouts already admitted still settle and draw, and deposits, withdrawals and Reclaims keep working.
  - The server sees the pause within 15 seconds and closes the shop too.
  - **Resume the program** undoes it, and only the owner can.
- **The Vault holds less than the program owes.** The Monitor alerts `the Vault holds X USDC, less than the program owes: …`. Pause the program now, then investigate.
- **The server's keys may be stolen.** The operator and the Pay Wallet are both on the VM. Together they can admit Checkouts against customers' Balances, advance their money to the Pay Wallet, and settle them as delivered. Advances and `settle`'s repayments together stay under the daily cap, so no more can leave a day than before advances.
  1. Pause the program. That also stops advances.
  2. Set the daily repay cap to 0. `settle` then sends everything to Proceeds, which only the owner can withdraw, and no advance can be made.
  3. Make fresh keys on the VM, once it's clean.
  4. **Change the operator** and **Change the Pay Wallet** in the Admin panel. Bitrefill must tag a new Pay Wallet before it pays anything.
  5. Put the new keys in `.env` and run `pm2 restart luckout-api`.

  A stolen fee payer only loses its SOL: replace its key in `.env`.

## A CSP report

`🛡️ The site's security policy blocked <what> (<directive>) on <page>`: a browser refused something on our site because the Content Security Policy (`apps/web/lib/csp.ts`) doesn't allow it. Each kind is reported once a day; every one is in the server's log (`csp: …`).

- **Something the site needs** (a new Privy or wallet host, a new image CDN, after an upgrade): add the host to `lib/csp.ts` and ship it. Until then that feature fails for everyone.
- **Nothing we use**, a script or connection to a host we've never heard of, or `inline` on a page: someone may have got markup or a script into a page, the build or a dependency. The policy blocked this attempt, but treat it as an attack in progress.
  1. Stop sales (above) until it's understood: a script that runs on our pages could sign with customers' wallets.
  2. Find the page and what put it there: the latest deploys and dependency updates first.
  3. Roll back the web (Vercel: promote the previous deployment) if a deploy brought it.

## Bitrefill's limits and client secret

- **`Luckout's paying address reached Bitrefill's limit ($10000.00 a day, $50000.00 a month); new checkouts are refused until it frees up`.**
  - Bitrefill tagged our paying address with these limits. Every card the Pay Wallet pays counts against them: a guest's, whatever its Checkout Email, and one on a customer's own Bitrefill account.
  - New checkouts are refused until the 24-hour and 30-day windows move on. Admin → Our paying address shows where it stands.
  - Only Bitrefill can raise the limits.
- **`Bitrefill login renewed (…): the new client lasts until <date>`.** Nothing to do. The server registered a new guest client by itself (`deploy/README.md`, "A Bitrefill client for guest checkout"). Customers' Bitrefill Connections stay on the client they were made under until it lapses, then they connect again.
- **`renewing the Bitrefill login failed (<reason>). The newest client lasts until <date>, in N day(s); tried again tomorrow`.** Renewing starts 60 days before the end, so there's time. It tries daily, and at once (at most hourly) if Bitrefill refuses the login.
  - `Bitrefill's registration failed: HTTP 5xx` or `no answer`: Bitrefill is down. Wait for tomorrow's try.
  - `HTTP 4xx`, or `Bitrefill refused the new client's login`: Bitrefill changed its registration. Try it by hand (`deploy/README.md`) and ask Bitrefill support.
  - Still failing a week before the date: register a client by hand and put it in the database. The `.env` is only read while the database holds no client, so delete the saved ones first (`DELETE FROM settings WHERE key = 'bitrefill_clients'`), put the new values in the `.env` with `BITREFILL_CLIENT_SECRET_EXPIRES_AT`, and `pm2 restart luckout-api`. Customers connected under the old clients connect again.
- **`…, and the newest client's secret expired on <date>: no card can be bought until it renews`.** As above, now. Nobody can buy a card or connect Bitrefill until a client is in place.
- **`⚠️ Luckout verifier [...]: couldn't renew its Bitrefill login (<why>): <reason>. The current one lasts until <date>; it tries again tomorrow`.** The verifier Worker renews its own client from 14 days before the end, so there's time. Look at `pnpm dlx wrangler@4.162.0 tail --env <environment>` in `apps/verifier`. Still failing a few days before the date: register its client by hand (`deploy/README.md`, the verifier, step 2) and set `BITREFILL_CLIENT_ID` and `BITREFILL_CLIENT_SECRET` as secrets, then delete the KV key so they seed it: find the namespace's id with `pnpm dlx wrangler@4.162.0 kv namespace list` (`luckout-verifier-staging-bitrefill`, or `luckout-verifier-bitrefill`), then `pnpm dlx wrangler@4.162.0 kv key delete bitrefill-client --namespace-id <id> --remote`. `🔑 … renewed its Bitrefill login …` needs nothing.

## The server won't start

`pm2 logs luckout-api --lines 200`. The key check comes before the database, so a server refused there has run no migration.

- **`SOLANA_CLUSTER=mainnet also needs …`:** fill in the listed values in `.env` (`MAINNET_REQUIRES` in `apps/server/src/main.ts`). It also names a `REDEMPTION_KEY` that isn't 64 hex characters, or a `SESSION_SECRET` under 32.
- **`couldn't read the program's Config (…)`:**
  - The RPC didn't answer: pm2 keeps restarting the server, and it starts once the RPC answers.
  - `the program at … isn't initialized`: `SOLANA_PROGRAM_ID` is wrong, or the program was never set up (`deploy/README.md`, A new program, step 5).
- **`SOLANA_… is the program's owner` or `proposed owner`:** the owner's key never goes on the server. Take it out of `.env`.
- **`SOLANA_OPERATOR_SECRET_KEY is …, but the program's operator is …`:** put the operator's key in `.env`. If the owner changed the operator, put the new key in.
- **`SOLANA_PAY_WALLET_SECRET_KEY doesn't own the program's Pay Wallet account …`:** the same, for the Pay Wallet.
- **`Another Luckout server is already running against this database`:** `pm2 list`, and stop the extra process. Exactly one may run.
- **`This database belongs to …, but SOLANA_PROGRAM_ID is …`** (or `SOLANA_CLUSTER`), or **`This database belongs to the NEAR deployment …`:** `DATABASE_URL` points at another deployment's database (`DeploymentLock`), which was left as it was: the check comes before any migration. Point it at this site's own.
- `SOLANA_CLUSTER` must be `localnet`, `devnet` or `mainnet`. Anything else stops the start.

## Rolling back a release

A release goes in this order: the program (upgraded by hand, staging's first), then the server (CI deploys it on the merge), then the web. How to go back depends on how far it got.

- **The program upgrade went wrong:**
  - Stop sales, and redeploy the build dumped before the upgrade (`deploy/README.md`, Upgrading a program, steps 1 and 6).
  - This only works if the release didn't change an account layout. An older build refuses any account a newer one wrote (`This account was written by a newer build`), so after a layout change, fix forward. The advances release (ADR-0016) changed only the layout of a Checkout that advanced: an older build refuses those, open or owed a refund, and works on every other account. So go back only when no Checkout has an advance or a pending refund (the Admin panel shows both as $0); otherwise fix forward.
  - Put back the server that goes with that program too.
- **The server:**
  - A failed deploy prints the command to go back: `bash deploy/remote-deploy.sh <branch> <earlier commit>`.
  - If the server was refused at its key check or its database check (`This database belongs to …`), nothing was migrated, and going back is safe.
  - Otherwise its migrations stay. Check `git diff <earlier> <failed> -- apps/server/src/Db.ts` first. A new table, or a new nullable or defaulted column, doesn't bother the old code. Anything else means fixing forward: revert or fix on `staging` by PR, then release.
- **The web:**
  - Vercel's Instant Rollback brings back the previous production deployment. On the Hobby plan it only goes back one.
  - Fixing forward is safer when the server changed too.
  - If a release's web never deployed, call the branch's Deploy Hook without echoing its URL: `read -rs HOOK && curl -fsS -X POST "$HOOK"; unset HOOK`.
- **The last resort: a dump.** Restore it as in [Restoring from a dump](#restoring-from-a-dump). Everything recorded after it is lost from the database and has to be read back from the chain. Before a release, take one by hand: `(umask 077; pg_dump -h 127.0.0.1 -U <role> <db> | gzip > ~/backups/prerelease-$(date +%F).sql.gz)`.

## Restoring from a dump

Every night at 03:00, each site dumps its database to `~/backups/luckout-<date>.sql.gz` (`deploy/backup.sh`, from the site user's crontab). It keeps the last 15 days and writes one line per night to `~/backups/backup.log`.

A dump that failed, came out incomplete, or isn't this site's database is thrown away, the older dumps are kept, and the admin chat gets "the nightly database dump failed (…)". To see why, run the crontab's command by hand as the site user (`crontab -l` shows it).

The dumps live on the VM itself, so they don't survive losing the VM. Copy a recent one to your own machine now and then, e.g. `scp luckout-staging-api-milesvm:backups/luckout-<date>.sql.gz .`.

To restore a broken or lost database (`<db>` and `<role>` are the site's, as in its `DATABASE_URL`):

1. **Stop the server**, so nothing writes while you restore: `pm2 stop luckout-api`. Customers' Balances are in the program and stay safe. Checkouts wait.
2. **An empty database.** A dump only loads into an empty one: into one that still has its tables, it stops at the first `CREATE TABLE` and changes nothing. As the Postgres admin (`ssh postgres-milesvm`), keep the broken one aside instead of dropping it (close any open `psql` sessions on it first):
   ```sql
   ALTER DATABASE <db> RENAME TO <db>_broken;
   CREATE DATABASE <db> OWNER <role>;
   ```
3. **Load the dump** as the site user, all or nothing:
   ```sh
   gunzip -c ~/backups/luckout-<date>.sql.gz | psql -h 127.0.0.1 -U <role> -d <db> -v ON_ERROR_STOP=1 --single-transaction
   ```
   Use the VM's own `psql`: recent `pg_dump` versions write `\restrict` lines that an older `psql` refuses.
4. **Keep the site's `.env` as it is.** Redemption Data, Checkout Emails and Bitrefill logins are sealed with its `REDEMPTION_KEY`. A dump restored under another key can't be read, so the key's backup matters as much as the dump. The database also records its cluster and program, so only this site's server starts on it.
5. **Park what could buy again.** On start the server resumes every open checkout. One restored at `waiting`, `admit`, `ordering`, `restock` or `pay` may have been admitted, ordered or paid after the dump. Resumed, it would take the customer's next Checkout number and charge again, or pay a new invoice. Park those first, as the site user:
   ```sh
   # Both are parked in one transaction, so a parked checkout is never admitted, ordered or paid again (and Retry now refuses it).
   psql -h 127.0.0.1 -U <role> -d <db> -v ON_ERROR_STOP=1 -c "UPDATE purchases SET step = 'stuck', error = 'Restored from a dump at ' || step || ': check by hand' WHERE step IN ('waiting', 'admit', 'ordering', 'restock', 'pay'); UPDATE checkouts SET step = 'stuck', error = 'Restored from a dump at ' || step || ': check by hand' WHERE step IN ('waiting', 'admit', 'ordering', 'restock', 'pay')"
   ```
   Those at `delivery`, `settle` or `draw` are safe to resume:
   - `delivery` only asks Bitrefill about its own invoice;
   - the program closes a card only once;
   - finishing a Draw only reads MagicBlock's stored value.

   Check the parked ones as in [A purchase is stuck](#a-purchase-is-stuck).
6. **Start it:** `pm2 start luckout-api`. It runs any migration newer than the dump; `/health` should answer 204.
7. **What happened after the dump** is missing from the database, and so from Admin, which reads it. Read it back from the chain:
   - **Checkouts.** The operator signs every `admit` and `settle`. Its transactions after the dump's time (on the explorer, or `solana transaction-history <operator>`) list every Checkout admitted or settled since, and each `admit` names its Checkout account.
   - **Cards paid for.** The Pay Wallet's outgoing USDC transfers after the dump's time each paid one checkout's invoice. Bitrefill support can tell from a payment's signature which invoice it paid, and whether the cards were delivered.
   - **Closing them.** The server won't finish checkouts it has no rows for, and the app can Reclaim only purchases in the database. A card Bitrefill delivered: get its code to the customer (Bitrefill also emailed it to their Checkout Email). Settling or reclaiming the rest needs a one-off script: `settle` signed by the operator, or `reclaim` signed by the customer's wallet after 24 hours. Anyone can send `finish_draw` for a round MagicBlock has answered.
   - **Customers.** Anyone who first signed in after the dump isn't in `known_accounts`, so their deposits aren't swept until they sign in again. Anyone who set a Checkout Email or connected Bitrefill since the dump does it again.
