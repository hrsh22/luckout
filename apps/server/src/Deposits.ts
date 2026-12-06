/**
 * Deposits arrive by themselves (ADR-0015). Each customer's Deposit Address is their Privy wallet. A one-time approval,
 * which they sign and we pay for, opens its USDC account and their Customer account and makes the Vault's authority
 * that USDC account's delegate. From then on `deposit_for`, which anyone may call, moves what arrives there into their
 * own Balance and nowhere else. The server calls it in a sweep every two minutes and whenever Alchemy's webhook says
 * something moved at a USDC account it watches (Watchlist). Less than 1 USDC waits until more arrives.
 *
 * We open a customer's own USDC account only with that approval, and anyone else's only when a withdrawal pays for it:
 * its owner can close it and take back the rent our fee payer put down.
 */
import { type CustomerAccount, MIN_DEPOSIT, type Mode } from "@luckout/api"
import {
  createApproveInstruction,
  createAssociatedTokenAccountIdempotentInstruction,
  getAssociatedTokenAddressSync
} from "@solana/spl-token"
import { PublicKey, SYSVAR_RENT_PUBKEY, type TransactionInstruction } from "@solana/web3.js"
import { Config, Context, Data, Effect, Layer, Option, Redacted, Schedule } from "effect"
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse
} from "effect/http"
import { SqlClient } from "effect/sql"
import { createHmac, timingSafeEqual } from "node:crypto"
import { Alerts } from "./Alerts.ts"
import type { Customer } from "./Program.ts"
import { type Outcome, type RawAccount, Solana, SolanaUnavailable } from "./Solana.ts"
import { Swap } from "./Swap.ts"

const MAX_APPROVAL = 2n ** 64n - 1n
/** A USDC account's size for rent: SPL Token's 165 bytes, and the 128 Solana counts for any account. */
const USDC_ACCOUNT_BYTES = 165 + 128
/** Failed deposits in a row before an account's alert: a blip or two (the RPC, a busy minute) isn't one. */
const FAILURES_BEFORE_ALERT = 3

/** A token account's balance and delegate (SPL Token's 165-byte layout). */
export const tokenAccount = (a: RawAccount) => ({
  amount: a.data.readBigUInt64LE(64),
  delegate: a.data.readUInt32LE(72) === 1 ? new PublicKey(a.data.subarray(76, 108)) : undefined,
  delegated: a.data.readBigUInt64LE(121)
})

export interface Prepared {
  readonly transaction: string
  readonly token: string
}

export type Account = CustomerAccount

/** A Customer account as the app and the Agent read it; null when they've never made the one-time approval. */
export const accountOf = (c: Customer | undefined): Account | null =>
  c
    ? {
      balance: String(c.balance),
      per_purchase_limit: String(c.per_purchase_limit),
      daily_limit: String(c.daily_limit),
      day: Number(c.day),
      spent_today: String(c.spent_today),
      default_mode: c.default_mode.kind === "Lucky" ? { lucky: c.default_mode.fields[0] } : "normal",
      premiums_paid: String(c.premiums_paid),
      cashback_received: String(c.cashback_received)
    }
    : null

const programMode = (m: Mode) => m === "normal" ? { kind: "Normal" } : { kind: "Lucky", fields: [m.lucky] }

export interface DepositStatus {
  /** The customer's Deposit Address: their Privy wallet. */
  readonly address: string
  /** Their approval stands: what arrives moves into their Balance by itself. */
  readonly approved: boolean
  /** USDC sitting at the address, not yet moved (base units). */
  readonly waiting: number
}

export class WatchlistUnavailable extends Data.TaggedError("WatchlistUnavailable")<{ readonly message: string }> {}

/** Alchemy takes at most this many addresses in one change of a webhook's list. */
const WATCHLIST_BATCH = 500

/**
 * The USDC accounts Alchemy's Address Activity webhook watches: a deposit at one calls /webhooks/deposits (below)
 * within seconds. Its id (ALCHEMY_WEBHOOK_ID) and the team's auth token (ALCHEMY_AUTH_TOKEN) come from Alchemy's
 * Webhooks page; both go with ALCHEMY_WEBHOOK_SIGNING_KEY, or deliveries we'd refuse would only spend compute units.
 * Without all three it watches nothing, and the two-minute sweep does the work alone.
 */
export class Watchlist extends Context.Service<Watchlist, {
  /** Has the webhook watch these addresses too; one it already watches changes nothing. */
  add(addresses: ReadonlyArray<string>): Effect.Effect<void, WatchlistUnavailable>
}>()("luckout/Watchlist") {
  static readonly layer = Layer.effect(
    Watchlist,
    Effect.gen(function*() {
      const id = yield* Config.option(Config.String("ALCHEMY_WEBHOOK_ID"))
      const token = yield* Config.option(Config.Redacted("ALCHEMY_AUTH_TOKEN"))
      const key = yield* Config.option(Config.Redacted("ALCHEMY_WEBHOOK_SIGNING_KEY"))
      const off = Watchlist.of({ add: () => Effect.void })
      if (Option.isNone(id) || Option.isNone(token)) return off
      if (Option.isNone(key)) {
        yield* Effect.logWarning(
          "ALCHEMY_WEBHOOK_ID is set without ALCHEMY_WEBHOOK_SIGNING_KEY: the webhook would call a route that isn't served, so it watches nothing"
        )
        return off
      }
      const http = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk, HttpClient.timeout("15 seconds"))
      const change = (addresses: ReadonlyArray<string>) =>
        http.execute(
          HttpClientRequest.patch("https://dashboard.alchemy.com/api/update-webhook-addresses").pipe(
            HttpClientRequest.setHeader("X-Alchemy-Token", Redacted.value(token.value)),
            HttpClientRequest.bodyJsonUnsafe({
              webhook_id: id.value,
              addresses_to_add: addresses,
              addresses_to_remove: []
            })
          )
        )
      return Watchlist.of({
        add: (addresses) =>
          Effect.forEach(
            Array.from(
              { length: Math.ceil(addresses.length / WATCHLIST_BATCH) },
              (_, i) => addresses.slice(i * WATCHLIST_BATCH, (i + 1) * WATCHLIST_BATCH)
            ),
            change,
            { discard: true }
          ).pipe(
            // Only the message: the request it came from carries the token.
            Effect.mapError((e) => new WatchlistUnavailable({ message: e.message }))
          )
      })
    })
  ).pipe(Layer.provide(FetchHttpClient.layer))
}

export class Deposits extends Context.Service<Deposits, {
  /** The customer's one-time approval (with their account, opened on `mode`, if they have none yet), for them to sign. */
  approval(
    wallet: string,
    mode: Mode
  ): Effect.Effect<{ readonly transaction: string; readonly token: string }, SolanaUnavailable>
  status(wallet: string): Effect.Effect<DepositStatus, SolanaUnavailable>
  /** The customer's Customer account: their Balance, Spending Limits and Default Mode. */
  account(wallet: string): Effect.Effect<Account | null, SolanaUnavailable>
  /** One pass over every customer's Deposit Address (it also runs every two minutes by itself). */
  readonly sweep: Effect.Effect<void>
  /** Runs a sweep soon, once, however many webhooks ask for one at once. */
  readonly nudge: Effect.Effect<void>
  /** What a withdrawal to `to` pays to open its USDC account, in micro-USDC: 0 when it has one. */
  withdrawalFee(wallet: string, to: string): Effect.Effect<number, SolanaUnavailable>
  /**
   * A withdrawal of `amount` from the Balance to any Solana address. One with no USDC account pays for opening it from
   * `amount` (withdrawalFee, refused above `fee`, what the customer was shown), and the rest arrives.
   */
  withdrawal(wallet: string, amount: number, to: string, fee: number): Effect.Effect<Prepared, SolanaUnavailable>
  /** New Spending Limits; u64's maximum is "No limit". */
  limits(wallet: string, perPurchase: bigint, daily: bigint): Effect.Effect<Prepared, SolanaUnavailable>
  defaultMode(wallet: string, mode: Mode): Effect.Effect<Prepared, SolanaUnavailable>
  /** Takes back a card nobody confirmed or failed within 24 hours (the program checks the time). */
  reclaim(wallet: string, purchaseId: string): Effect.Effect<Prepared, SolanaUnavailable>
  /** Keeps what a landed transaction deposited into or withdrew from `wallet`'s Balance, for its Activity. Never fails. */
  record(wallet: string, outcome: Outcome): Effect.Effect<void>
}>()("luckout/Deposits") {
  static readonly layer = Layer.effect(
    Deposits,
    Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient
      const solana = yield* Solana
      const alerts = yield* Alerts
      const swap = yield* Swap
      const watchlist = yield* Watchlist
      const program = solana.program

      // The mint never changes after the program starts, so a moment-old Config gives it without a read.
      const usdcOf = (wallet: PublicKey) =>
        Effect.map(solana.recentConfig, (c) => ({
          mint: c.usdc_mint,
          usdc: getAssociatedTokenAddressSync(c.usdc_mint, wallet)
        }))

      const approval = (walletText: string, mode: Mode) =>
        Effect.gen(function*() {
          const wallet = new PublicKey(walletText)
          if (!solana.feePayer) return yield* new SolanaUnavailable({ message: "the fee payer isn't set" })
          const { mint, usdc } = yield* usdcOf(wallet)
          const [account, customer] = yield* Effect.all([solana.account(usdc), solana.customer(wallet)], {
            concurrency: 2
          })
          // Their USDC account opens with their Customer account, once. One they've closed since isn't opened again at
          // our cost: USDC sent to it opens it, at the sender's.
          if (customer && !account) {
            return yield* new SolanaUnavailable({
              message:
                "Your Deposit Address's USDC account was closed. Send USDC there to open it again, then approve again."
            })
          }
          const ixs: Array<TransactionInstruction> = [
            ...(customer
              ? []
              : [createAssociatedTokenAccountIdempotentInstruction(solana.feePayer, usdc, wallet, mint)]),
            createApproveInstruction(usdc, program.vaultAuthority, wallet, MAX_APPROVAL)
          ]
          if (!customer) {
            ixs.push(
              program.instruction(
                "open",
                { wallet, payer: solana.feePayer, config: program.config, customer: program.customer(wallet) },
                { default_mode: programMode(mode) }
              )
            )
          }
          return yield* solana.prepare(ixs, wallet)
        })

      const status = (walletText: string) =>
        Effect.gen(function*() {
          const wallet = new PublicKey(walletText)
          const { usdc } = yield* usdcOf(wallet)
          const [account, customer] = yield* Effect.all([solana.account(usdc), solana.customer(wallet)], {
            concurrency: 2
          })
          const t = account && account.data.length >= 165 ? tokenAccount(account) : undefined
          return {
            address: walletText,
            approved: customer !== undefined && (t?.delegate?.equals(program.vaultAuthority) ?? false),
            waiting: Number(t?.amount ?? 0n)
          }
        })

      const record = (walletText: string, o: Outcome) =>
        Effect.gen(function*() {
          const wallet = new PublicKey(walletText)
          const mine = (name: string) =>
            o.events.filter((e) => e.name === name && (e.data.customer as PublicKey).equals(wallet))
          const sum = (es: ReadonlyArray<{ readonly data: Record<string, unknown> }>) =>
            es.reduce((s, e) => s + BigInt(String(e.data.amount)), 0n)
          const keep = (
            kind: "deposit" | "withdrawal",
            amount: bigint,
            fee = 0n,
            to: string | null = null
          ) => sql`INSERT INTO balance_moves (signature, account_id, kind, amount, fee, to_address)
                VALUES (${o.signature}, ${walletText}, ${kind}, ${Number(amount)}, ${
                  Number(fee)
                }, ${to}) ON CONFLICT DO NOTHING`
          const deposited = mine("Deposited")
          if (deposited.length > 0) yield* keep("deposit", sum(deposited))
          const withdrawn = mine("Withdrawn")
          if (withdrawn.length === 0) return
          // A withdrawal to an address with no USDC account pays for opening it with a part to the Pay Wallet (withdrawal).
          const { pay_wallet } = yield* solana.config
          const toUs = withdrawn.filter((e) => (e.data.to as PublicKey).equals(pay_wallet))
          const main = withdrawn.find((e) => !(e.data.to as PublicKey).equals(pay_wallet))
          if (!main) return yield* keep("withdrawal", sum(withdrawn))
          // Named by the address the customer gave: the owner of the USDC account it landed in.
          const usdc = main.data.to as PublicKey
          const [account] = yield* solana.accounts([usdc])
          const to = account && account.data.length >= 64 ? new PublicKey(account.data.subarray(32, 64)) : usdc
          yield* keep("withdrawal", sum(withdrawn), sum(toUs), to.toBase58())
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning(`couldn't keep ${o.signature} in ${walletText}'s Activity`, cause)
          )
        )

      const depositFor = (wallet: PublicKey, usdc: PublicKey) =>
        solana.send(
          [
            program.instruction("deposit_for", {
              config: program.config,
              customer: program.customer(wallet),
              source: usdc,
              vault: program.vault,
              vault_authority: program.vaultAuthority
            })
          ],
          [],
          () => Effect.void
        )

      // ponytail: in memory, so a restart counts afresh; fine for one process (ADR-0006).
      const failures = new Map<string, number>()
      // Each alert reads the same for its account every time, so Alerts sends it at most once an hour while it lasts.
      const depositFailed = (accountId: string, message: string) =>
        Effect.gen(function*() {
          yield* Effect.logWarning(`deposit for ${accountId} failed: ${message}`)
          const n = (failures.get(accountId) ?? 0) + 1
          failures.set(accountId, n)
          if (n >= FAILURES_BEFORE_ALERT) {
            yield* alerts.admin({
              kind: "warning",
              title: "A customer's deposits keep failing",
              text: "USDC at their Deposit Address isn't reaching their Balance.",
              // The same words for the account each time (no error here), so Alerts sends it at most hourly.
              todo: 'The server log says why (search "deposit for").',
              details: [["Account", accountId]],
              links: [{ label: "Their purchases", page: `/admin/purchases?account=${encodeURIComponent(accountId)}` }]
            })
          }
        })

      // In memory, so a restart adds them all again, which changes nothing (ADR-0006).
      const watched = new Set<string>()

      const sweep = Effect.gen(function*() {
        const config = yield* solana.config
        const rows = yield* sql<
          { account_id: string; approval_lost_at: Date | string | null }
        >`SELECT account_id, approval_lost_at FROM known_accounts`.pipe(Effect.orDie)
        const customers = rows.flatMap((r) => {
          try {
            const wallet = new PublicKey(r.account_id)
            return [{ ...r, wallet, usdc: getAssociatedTokenAddressSync(config.usdc_mint, wallet) }]
          } catch {
            return []
          }
        })
        const accounts = yield* solana.accounts(customers.map((c) => c.usdc))
        const approvedUsdc: Array<string> = []
        for (const [i, c] of customers.entries()) {
          const a = accounts[i]
          if (!a || a.data.length < 165) continue
          const t = tokenAccount(a)
          const ours = t.delegate?.equals(program.vaultAuthority) ?? false
          if (ours) approvedUsdc.push(c.usdc.toBase58())
          const movable = ours ? (t.amount < t.delegated ? t.amount : t.delegated) : 0n
          if (movable >= MIN_DEPOSIT) {
            yield* depositFor(c.wallet, c.usdc).pipe(
              Effect.tap((o) => record(c.account_id, o)),
              Effect.andThen(Effect.sync(() => failures.delete(c.account_id))),
              Effect.andThen(
                alerts.customer(c.account_id, `$${(Number(movable) / 1e6).toFixed(2)} arrived in your Luckout balance.`)
              ),
              Effect.catch((e) => depositFailed(c.account_id, e.message))
            )
          }
          // Another app's approval replaced ours: what arrives stays at the address until they approve again.
          if (!ours && t.amount >= MIN_DEPOSIT && !c.approval_lost_at) {
            yield* sql`UPDATE known_accounts SET approval_lost_at = now() WHERE account_id = ${c.account_id}`.pipe(
              Effect.orDie
            )
            yield* alerts.customer(
              c.account_id,
              "USDC is waiting at your Deposit Address, but its approval for Luckout was replaced. Open Wallet in the app to approve it again."
            )
            yield* alerts.admin({
              kind: "info",
              title: "A customer's deposit approval was replaced",
              text:
                "Another app's approval replaced ours at their Deposit Address, so what arrives waits there until they approve again in Wallet. They've been told.",
              details: [["Account", c.account_id]]
            })
          }
          if (ours && c.approval_lost_at) {
            yield* sql`UPDATE known_accounts SET approval_lost_at = NULL WHERE account_id = ${c.account_id}`.pipe(
              Effect.orDie
            )
          }
        }
        // Approved accounts the webhook doesn't watch yet: a customer's first sweep after their approval. After the
        // deposits, so a slow answer from Alchemy holds none up. Marked before asking, so a sweep at the same time
        // doesn't ask too; unmarked if it doesn't go through, for the next sweep to try again.
        const unwatched = approvedUsdc.filter((u) => !watched.has(u))
        if (unwatched.length > 0) {
          unwatched.forEach((u) => watched.add(u))
          yield* watchlist.add(unwatched).pipe(
            Effect.onError(() => Effect.sync(() => unwatched.forEach((u) => watched.delete(u)))),
            Effect.catch((e) =>
              Effect.logWarning(
                `the deposit webhook couldn't watch ${unwatched.length} more Deposit Addresses, so their deposits wait for the sweep: ${e.message}`
              )
            )
          )
        }
      }).pipe(Effect.catchCause((cause) => Effect.logError("deposit sweep failed", cause)))

      // ponytail: one flag, one process (ADR-0006).
      let pending = false
      const nudge = Effect.suspend(() => {
        if (pending) return Effect.void
        pending = true
        return Effect.forkDetach(
          Effect.sleep("3 seconds").pipe(
            Effect.andThen(Effect.sync(() => void (pending = false))),
            Effect.andThen(sweep)
          )
        )
      }).pipe(Effect.asVoid)

      const customerAccounts = (wallet: PublicKey) => ({
        wallet,
        config: program.config,
        customer: program.customer(wallet)
      })
      /** Where a withdrawal from `walletText` to `toText` lands: `toText`'s USDC account. */
      const destination = (walletText: string, toText: string) =>
        Effect.gen(function*() {
          const wallet = new PublicKey(walletText)
          const to = yield* Effect.try({
            try: () => new PublicKey(toText),
            catch: () => new SolanaUnavailable({ message: "That isn't a Solana address" })
          })
          // USDC sent there moves straight back into the Balance (deposit_for): a withdrawal that only costs fees.
          if (to.equals(wallet)) {
            return yield* new SolanaUnavailable({
              message:
                "That's your own Deposit Address: what lands there moves back into your balance. Send it to another address."
            })
          }
          const { mint } = yield* usdcOf(wallet)
          return { wallet, to, mint, usdc: getAssociatedTokenAddressSync(mint, to, true) }
        })
      /**
       * Opening `usdc`'s account, in micro-USDC: its rent at SOL's price, rounded up to the cent, or 0 when it's open.
       * Its owner, not us, gets that rent back when it closes, so we never open one for free.
       */
      const openingFee = (usdc: PublicKey) =>
        Effect.gen(function*() {
          const [account, rent] = yield* solana.accounts([usdc, SYSVAR_RENT_PUBKEY])
          if (account) return 0
          if (!rent) {
            return yield* new SolanaUnavailable({
              message: "Solana didn't say what rent costs. Try again in a minute."
            })
          }
          // The Rent sysvar: lamports per byte-year, then the years of it that make an account rent-exempt (f64).
          const lamports = USDC_ACCOUNT_BYTES * Number(rent.data.readBigUInt64LE(0)) * rent.data.readDoubleLE(8)
          const price = yield* swap.solPrice.pipe(Effect.mapError((e) => new SolanaUnavailable({ message: e.message })))
          return Math.ceil((lamports / 1e9) * price * 100) * 10_000
        })
      const withdrawalFee = (walletText: string, toText: string) =>
        Effect.flatMap(destination(walletText, toText), (d) => openingFee(d.usdc))
      const withdrawal = (walletText: string, amount: number, toText: string, agreed: number) =>
        Effect.gen(function*() {
          const feePayer = solana.feePayer
          if (!feePayer) return yield* new SolanaUnavailable({ message: "the fee payer isn't set" })
          const d = yield* destination(walletText, toText)
          const fee = yield* openingFee(d.usdc)
          const cost = `$${(fee / 1e6).toFixed(2)}`
          if (fee > agreed) {
            return yield* new SolanaUnavailable({
              message: `That address has no USDC account yet. Opening one costs ${cost} now: check and try again.`
            })
          }
          if (amount <= fee) {
            return yield* new SolanaUnavailable({
              message: `That's less than the ${cost} it costs to open that address's USDC account.`
            })
          }
          const withdraw = (micro: number, to: PublicKey) =>
            program.instruction(
              "withdraw",
              { ...customerAccounts(d.wallet), vault: program.vault, vault_authority: program.vaultAuthority, to },
              { amount: BigInt(micro) }
            )
          const config = yield* solana.config
          return yield* solana.prepare([
            // Opened only when paid for, the fee going to the Pay Wallet. Found open but closed before this lands, it
            // fails instead.
            ...(fee > 0
              ? [
                createAssociatedTokenAccountIdempotentInstruction(feePayer, d.usdc, d.to, d.mint),
                withdraw(fee, config.pay_wallet)
              ]
              : []),
            withdraw(amount - fee, d.usdc)
          ], d.wallet)
        })
      const limits = (walletText: string, perPurchase: bigint, daily: bigint) => {
        const wallet = new PublicKey(walletText)
        return solana.prepare([
          program.instruction("set_limits", customerAccounts(wallet), { per_purchase: perPurchase, daily })
        ], wallet)
      }
      const defaultMode = (walletText: string, mode: Mode) => {
        const wallet = new PublicKey(walletText)
        return solana.prepare([
          program.instruction("set_default_mode", customerAccounts(wallet), { mode: programMode(mode) })
        ], wallet)
      }
      const reclaim = (walletText: string, purchaseId: string) =>
        Effect.gen(function*() {
          const [row] = yield* sql<{ position: number; address: string | null }>`
            SELECT p.position, c.address FROM purchases p JOIN checkouts c ON c.id = p.checkout_id
            WHERE p.id = ${purchaseId} AND p.account_id = ${walletText}`.pipe(Effect.orDie)
          if (!row?.address) return yield* new SolanaUnavailable({ message: "That purchase can't be reclaimed" })
          const wallet = new PublicKey(walletText)
          const checkout = yield* solana.checkout(new PublicKey(row.address))
          if (!checkout) return yield* new SolanaUnavailable({ message: "That purchase is already closed" })
          return yield* solana.prepare([
            program.instruction(
              "reclaim",
              { ...customerAccounts(wallet), checkout: new PublicKey(row.address), checkout_payer: checkout.payer },
              { card: row.position }
            )
          ], wallet)
        })

      yield* sweep.pipe(Effect.repeat(Schedule.spaced("2 minutes")), Effect.forkScoped)
      const account = (walletText: string) =>
        Effect.try({
          try: () => new PublicKey(walletText),
          catch: () => new SolanaUnavailable({ message: `${walletText} isn't a Solana wallet` })
        }).pipe(
          Effect.flatMap(solana.customer),
          Effect.map(accountOf)
        )

      return Deposits.of({
        approval,
        status,
        account,
        sweep,
        nudge,
        withdrawalFee,
        withdrawal,
        limits,
        defaultMode,
        reclaim,
        record
      })
    })
  )
}

/**
 * Alchemy's Address Activity webhook: something moved at a USDC account it watches (Watchlist), so sweep soon. Signed
 * with ALCHEMY_WEBHOOK_SIGNING_KEY; without it the route isn't served and the two-minute sweep does the work alone.
 */
export const DepositsWebhook = Layer.unwrap(Effect.gen(function*() {
  const deposits = yield* Deposits
  const key = yield* Config.option(Config.Redacted("ALCHEMY_WEBHOOK_SIGNING_KEY"))
  if (Option.isNone(key)) return Layer.empty
  return HttpRouter.add(
    "POST",
    "/webhooks/deposits",
    Effect.gen(function*() {
      const req = yield* HttpServerRequest.HttpServerRequest
      const body = yield* req.text
      const given = Buffer.from(String(req.headers["x-alchemy-signature"] ?? ""))
      const expected = Buffer.from(createHmac("sha256", Redacted.value(key.value)).update(body).digest("hex"))
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
        return HttpServerResponse.empty({ status: 401 })
      }
      yield* deposits.nudge
      return HttpServerResponse.empty({ status: 200 })
    }).pipe(Effect.catch(() => Effect.succeed(HttpServerResponse.empty({ status: 400 }))))
  )
}))
