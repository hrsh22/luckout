import {
  ADMIN_LIST_LIMIT,
  AdminBuffer,
  AdminInvalid,
  AdminLogin,
  AdminOverview,
  AdminPurchase,
  AdminUser,
  type AdminWithdrawTo,
  AttentionPurchase,
  GUEST_LIMITS,
  NotFound,
  type OwnerAction,
  type PurchaseInvalid,
  REFUND_DUE_DAYS,
  type ShopStatus,
  UndeliveredCard
} from "@luckout/api"
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync
} from "@solana/spl-token"
import {
  PublicKey,
  SystemProgram,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_RENT_PUBKEY,
  TransactionInstruction
} from "@solana/web3.js"
import { Config, Context, Effect, Layer, Option } from "effect"
import { createHash, createPublicKey, randomUUID, verify } from "node:crypto"
import { SqlClient } from "effect/sql"
import { Alerts, purchasePage } from "./Alerts.ts"
import { Bitrefill, type InvoiceFacts, paymentSeen, refundWord } from "./Bitrefill.ts"
import { alertLines, setAlertLine } from "./Monitor.ts"
import {
  GUEST_COUNTED_AT,
  OPEN_STEPS,
  PAYING_LIMITS,
  payingUse,
  retryPurchase,
  retryStep,
  STEP_WORDS
} from "./Purchases.ts"
import { Sales } from "./Sales.ts"
import { SealKey, unsealWith } from "./Seal.ts"
import { isSignature, maxCashback } from "./Program.ts"
import { type RawAccount, Solana } from "./Solana.ts"

// The admin panel's server side. Only accounts in ADMIN_ACCOUNTS get anything; everyone else is
// told the page doesn't exist. The reserve, Proceeds, pausing, caps and funding our keys are transactions prepared
// here for the owner to sign in their own wallet (ADR-0015), and the program checks the owner itself. The one move
// signed here is a withdrawal from our own keys: to the owner, or to another wallet once the owner's own wallet has
// signed for exactly that withdrawal.

/** Customers on the users list: each costs one account read per load. */
const USERS_SHOWN = ADMIN_LIST_LIMIT
/** Purchases the overview lists as needing attention; the count of all of them comes with it. */
const ATTENTION_SHOWN = 20
/** Undelivered cards we paid for that the overview lists: those whose refund from Bitrefill hasn't arrived first, then the latest paid. */
const UNDELIVERED_SHOWN = 50

const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111")
/** USDC's decimals, which a checked transfer states. */
const USDC_DECIMALS = 6
/** What a withdrawal leaves the fee payer: above rent, and its own fees for a while (0.01 SOL). */
export const FEE_PAYER_KEEPS = 10_000_000n
/** How long the owner has to sign a withdrawal to another wallet, which can be sent once. */
const WITHDRAW_SIGN_WITHIN = 10 * 60_000
/** Withdrawals waiting for the owner at most: more is someone asking over and over. */
const WITHDRAWALS_WAITING = 20
/** DER prefix of an Ed25519 public key, for node:crypto: the 32-byte key follows. */
const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex")
/** Whether `signature` is `key`'s Ed25519 signature of `message`, as a wallet's signMessage makes it. */
const signedBy = (key: PublicKey, message: Buffer, signature: Buffer) =>
  signature.length === 64 &&
  verify(
    null,
    message,
    createPublicKey({ key: Buffer.concat([ED25519_SPKI, key.toBuffer()]), format: "der", type: "spki" }),
    signature
  )
const solText = (lamports: bigint | number) => `${Number(lamports) / 1e9} SOL`
const usdText = (micro: bigint | number) => `$${(Number(micro) / 1e6).toFixed(2)}`
const most = (a: bigint) => String(a > 0n ? a : 0n)

/** An upgradeable loader account: a buffer (tag 1) or a program's data (tag 3), with its authority and the build it holds. */
const loaderAccount = (a: RawAccount | undefined, tag: 1 | 3) => {
  if (!a?.owner.equals(LOADER) || a.data.length < 4 || a.data.readUInt32LE(0) !== tag) return undefined
  const at = tag === 1 ? 4 : 12
  return {
    authority: a.data[at] === 1 ? new PublicKey(a.data.subarray(at + 1, at + 33)) : null,
    build: a.data.subarray(at + 33)
  }
}

/** solana-verify's executable hash: sha256 of the build without its trailing zeros. */
const buildHash = (build: Buffer) => {
  let n = build.length
  while (n > 0 && build[n - 1] === 0) n--
  return createHash("sha256").update(build.subarray(0, n)).digest("hex")
}

const keyOf = (text: string) =>
  Effect.try({
    try: () => new PublicKey(text),
    catch: () => new AdminInvalid({ message: `${text} isn't a Solana address` })
  })

/** What Bitrefill said about a checkout's invoice, as kept (Purchases, Monitor: without emails). */
type Kept = Omit<InvoiceFacts, "recipients">
const bitrefillTimes = (b: Kept) =>
  Object.fromEntries(
    (["created", "detected", "confirmed", "delivered"] as const).flatMap((k) => b[k] ? [[k, b[k]]] : [])
  )

interface Row {
  id: string
  account_id: string
  voucher_name: string
  package_value: string
  step: string
  error: string | null
  attempts: number
  created_at: Date | string
}

export class Admin extends Context.Service<Admin, {
  isAdmin(accountId: string): boolean
  readonly overview: Effect.Effect<AdminOverview>
  /** The latest purchases, or one account's; with `id`, only that purchase, however old. */
  purchases(accountId?: string, id?: string): Effect.Effect<ReadonlyArray<AdminPurchase>>
  readonly users: Effect.Effect<ReadonlyArray<AdminUser>>
  /** Stops or restarts new purchases on the server (no wallet needed). */
  setSales(open: boolean, by: string): Effect.Effect<ShopStatus>
  /** Runs a purchase's next step now instead of after its backoff. Never re-buys or re-charges. */
  retry(id: string, by: string): Effect.Effect<void, PurchaseInvalid>
  /**
   * An owner transaction for admin `by`, unsigned: the owner pays its fee and signs it alone (the proposed owner, for
   * `accept_owner`), and `sendOwner` sends it.
   */
  ownerTransaction(
    by: string,
    action: OwnerAction
  ): Effect.Effect<{ readonly transaction: string; readonly token: string }, NotFound | AdminInvalid>
  /** Sends an owner transaction as the owner's wallet signed it (it pays its own fee), and waits until it lands. */
  sendOwner(by: string, transaction: string): Effect.Effect<{ readonly signature: string }, NotFound | AdminInvalid>
  /**
   * Sends `lamports` from our fee payer to the owner's wallet, or to `to` once the owner signed for it
   * (`withdrawApproved`), leaving it FEE_PAYER_KEEPS, and waits until it lands. The Pay Wallet's float comes back through
   * Purchases, under its lock.
   */
  withdrawFees(
    by: string,
    lamports: number,
    to?: string
  ): Effect.Effect<{ readonly signature: string }, NotFound | AdminInvalid>
  /**
   * Admin `by` asks to send money from one of our keys to the wallet `w.to`: the text the owner's own wallet must sign,
   * good once, for 10 minutes. Nothing moves until `withdrawApproved`.
   */
  withdrawRequest(
    by: string,
    w: AdminWithdrawTo
  ): Effect.Effect<{ readonly id: string; readonly message: string }, NotFound | AdminInvalid>
  /**
   * The owner's signature (base64) on the text of request `id`, which admin `by` asked for: the withdrawal to send, once,
   * if the program's owner signed exactly that text, in time, and is still the owner.
   */
  withdrawApproved(by: string, id: string, signature: string): Effect.Effect<AdminWithdrawTo, NotFound | AdminInvalid>
  /** Admin `by` moves where the admins hear the fee payer (lamports) or the Pay Wallet (micro-USDC) is low. */
  setAlertLine(by: string, role: "feePayer" | "payWallet", below: number): Effect.Effect<void>
  /** A buffer holding a build for an upgrade: its hash, to check against CI's, and whether the program can take it. */
  buffer(by: string, address: string): Effect.Effect<AdminBuffer, NotFound | AdminInvalid>
  /** Admin `by` saw Bitrefill's refund for checkout `id`'s undelivered cards reach the Pay Wallet, in transaction `tx`. */
  claimed(id: string, tx: string, by: string): Effect.Effect<void, NotFound | AdminInvalid>
  /** Admin `by` says the refund recorded for checkout `id` isn't Bitrefill's: the mark goes, and its transfer is never taken for it again. */
  unclaimed(id: string, by: string): Effect.Effect<void, NotFound>
}>()("luckout/Admin") {
  static readonly layer = Layer.effect(
    Admin,
    Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient
      const solana = yield* Solana
      const sealKey = yield* SealKey
      /** A sealed login list (Auth.ts); nothing if it's missing or can't be opened. */
      const unsealed = <A>(aad: string, sealed: string | null): A | undefined => {
        if (!sealed || Option.isNone(sealKey)) return undefined
        try {
          return unsealWith(sealKey.value, aad, sealed) as A
        } catch {
          return undefined
        }
      }
      const sales = yield* Sales
      const alerts = yield* Alerts
      const bitrefill = yield* Bitrefill
      const admins = new Set(
        (yield* Config.String("ADMIN_ACCOUNTS").pipe(Config.withDefault(""))).split(",").map((a) => a.trim()).filter(
          Boolean
        )
      )

      const counted = sql.literal(GUEST_COUNTED_AT)
      const overview = Effect.gen(function*() {
        const config = yield* solana.config
        const [
          verifier,
          vault,
          payWallet,
          feePayerSol,
          lines,
          purchases,
          attention,
          shop,
          checkout,
          paying,
          undelivered
        ] = yield* Effect.all([
          solana.verifier,
          solana.account(config.vault),
          solana.account(config.pay_wallet),
          solana.feePayer ? solana.balance(solana.feePayer) : Effect.succeed(undefined),
          alertLines.pipe(Effect.provideService(SqlClient.SqlClient, sql)),
          sql<{ today: number; delivered: number }>`
            SELECT count(*)::int AS today, count(*) FILTER (WHERE step = 'settled')::int AS delivered
            FROM purchases WHERE created_at > now() - interval '1 day'`,
          // Oldest first: they are the closest to the customer's Reclaim at 24 hours. `total` counts them all,
          // before the limit, so the panel can say how many it isn't showing.
          sql<Row & { checkout_step: string; total: number }>`
            SELECT p.id, p.account_id, p.voucher_name, p.package_value, p.step, p.error, c.attempts, p.created_at, c.step AS checkout_step,
                   count(*) OVER ()::int AS total
            FROM purchases p JOIN checkouts c ON c.id = p.checkout_id
            WHERE p.step IN ('stuck', 'waiting', 'restock') OR (p.step IN ${
              sql.in(OPEN_STEPS)
            } AND p.created_at < now() - interval '15 minutes')
            ORDER BY p.created_at LIMIT ${ATTENTION_SHOWN}`,
          sales.status,
          // Per Checkout Email, counted the way Purchases checks Bitrefill's limits; the busiest on each figure.
          sql<{ emails: number; connected: number; orders: number; daily: string; monthly: string }>`
            SELECT (SELECT count(*)::int FROM checkout_emails) AS emails, (SELECT count(*)::int FROM bitrefill_connections) AS connected,
                   COALESCE(max(orders), 0)::int AS orders, COALESCE(max(daily), 0)::text AS daily, COALESCE(max(monthly), 0)::text AS monthly
            FROM (
              SELECT count(*) FILTER (WHERE ${counted} > now() - interval '1 day') AS orders,
                     COALESCE(sum(reference_price) FILTER (WHERE ${counted} > now() - interval '1 day'), 0) AS daily,
                     COALESCE(sum(reference_price) FILTER (WHERE ${counted} > now() - interval '30 days'), 0) AS monthly
              FROM purchases
              WHERE email_key IS NOT NULL AND created_at > now() - interval '32 days'
                AND step <> 'rejected' AND NOT (step = 'failed' AND invoice_id IS NULL)
              GROUP BY email_key) per_email`,
          payingUse(sql),
          // Each card we paid Bitrefill for and it didn't deliver: a failed card of a checkout whose payment landed.
          sql<{
            id: string
            checkout_id: string
            account_id: string
            voucher_name: string
            package_value: string
            invoice_id: string | null
            pay_tx: { signature: string }
            ordered_at: Date | string | null
            reference_price: string | number
            advance: string | number | null
            refund_pending: string | number | null
            refund_paid_at: Date | string | null
            refund_tx: string | null
            settle_tx: { signature: string } | null
            claimed_tx: string | null
            claimed_at: Date | string | null
            claimed_by: string | null
            refund_short: string | number | null
            bitrefill: Kept | null
            unsure: boolean
            overdue: boolean
          }>`
            SELECT p.id, p.checkout_id, p.account_id, p.voucher_name, p.package_value, COALESCE(p.invoice_id, c.invoice_id) AS invoice_id, c.pay_tx,
                   c.ordered_at, p.reference_price, c.advance, p.refund_pending, p.refund_paid_at, p.refund_tx, p.settle_tx, c.claimed_tx, c.claimed_at, c.claimed_by,
                   c.refund_short, c.bitrefill,
                   c.claimed_by = 'server' AND c.claimed_from IS DISTINCT FROM c.pay_to AS unsure,
                   c.claimed_tx IS NULL AND c.ordered_at < now() - make_interval(days => ${REFUND_DUE_DAYS}) AS overdue
            FROM purchases p JOIN checkouts c ON c.id = p.checkout_id
            WHERE p.step = 'failed' AND c.pay_tx IS NOT NULL
            ORDER BY c.claimed_at IS NOT NULL, c.ordered_at DESC NULLS LAST, c.id, p.position LIMIT ${UNDELIVERED_SHOWN}`
        ], { concurrency: "unbounded" })
        const p = purchases[0] ?? { today: 0, delivered: 0 }
        const held = vault ? Number(vault.data.readBigUInt64LE(64)) : 0
        const free = Number(config.free_reserve)
        const fixed = config.cashback_cap.fixed === null ? null : Number(config.cashback_cap.fixed)
        const today = BigInt(Math.floor(Date.now() / 86_400_000))
        return new AdminOverview({
          cluster: solana.cluster,
          program: {
            id: solana.program.id.toBase58(),
            owner: config.owner.toBase58(),
            ...(config.pending_owner ? { pendingOwner: config.pending_owner.toBase58() } : {}),
            operator: config.operator.toBase58(),
            usdcMint: config.usdc_mint.toBase58(),
            vault: config.vault.toBase58(),
            payWallet: config.pay_wallet.toBase58(),
            paused: config.paused,
            ...(config.guardian.equals(PublicKey.default) ? {} : { guardian: config.guardian.toBase58() }),
            ...(verifier ? { verifier: verifier.toBase58() } : {})
          },
          salesStopped: shop.reason === "stopped",
          reserve: {
            free,
            locked: Number(config.locked_reserve),
            proceeds: Number(config.proceeds),
            maxCashback: Number(maxCashback(config)),
            cashbackCap: { fixed, reserveBps: config.cashback_cap.reserve_bps },
            minLuckyCheckout: Number(config.min_lucky_checkout),
            held,
            customers: held - free - Number(config.locked_reserve) - Number(config.proceeds)
          },
          repay: {
            dailyCap: Number(config.repay_daily_cap),
            repaidToday: config.repay_day === today ? Number(config.repaid_today) : 0,
            advanced: Number(config.advanced),
            refundsPending: Number(config.refunds_pending)
          },
          stats: {
            luckySettled: Number(config.lucky_settled),
            luckyAmountTotal: Number(config.lucky_amount_total),
            luckyPaidTotal: Number(config.lucky_paid_total)
          },
          keys: [
            ...(solana.feePayer && feePayerSol !== undefined
              ? [{
                role: "feePayer" as const,
                address: solana.feePayer.toBase58(),
                balance: String(feePayerSol),
                alertBelow: String(lines.feePayer),
                withdrawable: most(feePayerSol - FEE_PAYER_KEEPS)
              }]
              : []),
            {
              role: "payWallet" as const,
              // The program keeps the Pay Wallet's USDC account; USDC is sent to the wallet that owns it.
              address:
                (payWallet ? new PublicKey(payWallet.data.subarray(32, 64)) : solana.payWallet ?? config.pay_wallet)
                  .toBase58(),
              usdcAccount: config.pay_wallet.toBase58(),
              balance: String(payWallet ? payWallet.data.readBigUInt64LE(64) : 0n),
              alertBelow: String(lines.float),
              withdrawable: most((payWallet ? payWallet.data.readBigUInt64LE(64) : 0n) - config.refunds_pending)
            }
          ],
          purchases: {
            today: p.today,
            deliveredToday: p.delivered,
            attention: attention.map((r) =>
              new AttentionPurchase({
                id: r.id,
                accountId: r.account_id,
                voucherName: r.voucher_name,
                value: r.package_value,
                step: r.step,
                ...(r.error ? { error: r.error } : {}),
                attempts: r.attempts,
                createdAt: new Date(r.created_at).toISOString(),
                retryable: retryStep(r, r.checkout_step) !== undefined
              })
            ),
            attentionTotal: attention[0]?.total ?? 0
          },
          checkout: {
            guest: bitrefill.guest,
            emails: checkout[0]?.emails ?? 0,
            connected: checkout[0]?.connected ?? 0,
            limits: { orders: GUEST_LIMITS.orders, daily: GUEST_LIMITS.daily, monthly: GUEST_LIMITS.monthly },
            busiest: {
              orders: checkout[0]?.orders ?? 0,
              daily: Number(checkout[0]?.daily ?? 0),
              monthly: Number(checkout[0]?.monthly ?? 0)
            }
          },
          paying: { ...paying, limits: PAYING_LIMITS },
          undelivered: undelivered.map((r) => {
            const pending = Number(r.refund_pending ?? 0)
            return new UndeliveredCard({
              purchaseId: r.id,
              checkoutId: r.checkout_id,
              accountId: r.account_id,
              voucherName: r.voucher_name,
              value: r.package_value,
              invoiceId: r.invoice_id ?? "",
              payTx: r.pay_tx.signature,
              ...(r.ordered_at ? { paidAt: new Date(r.ordered_at).toISOString() } : {}),
              amount: Number(r.reference_price),
              advance: Number(r.advance ?? 0),
              refund: pending === 0 ? "paid" : r.refund_paid_at ? "paidLater" : "pending",
              ...(pending > 0 ? { refundPending: pending } : {}),
              ...(pending === 0 && r.settle_tx
                ? { refundTx: r.settle_tx.signature }
                : r.refund_tx
                ? { refundTx: r.refund_tx }
                : {}),
              ...(r.claimed_tx && r.claimed_at
                ? {
                  claimed: {
                    tx: r.claimed_tx,
                    at: new Date(r.claimed_at).toISOString(),
                    by: r.claimed_by ?? "",
                    ...(r.unsure ? { unsure: true } : {}),
                    ...(r.refund_short ? { short: Number(r.refund_short) } : {})
                  }
                }
                : {}),
              bitrefillRefunded: r.bitrefill ? refundWord(r.bitrefill) : "unknown",
              ...(r.bitrefill ? { paymentSeen: paymentSeen(r.bitrefill, r.pay_tx.signature) } : {}),
              overdue: r.overdue === true
            })
          })
        })
      }).pipe(Effect.orDie)

      const purchaseList = (accountId?: string, id?: string) =>
        sql<
          Row & {
            checkout_id: string
            currency: string | null
            requested_mode: AdminPurchase["mode"] | null
            admitted: { mode: AdminPurchase["mode"]; max_price: string } | null
            reference_price: string | number
            draw: { final_price: string | number; cashback: string | number } | null
            invoice_id: string | null
            pay_tx: { signature: string } | null
            pay_amount: string | number | null
            admit_tx: { signature: string } | null
            settle_tx: { signature: string } | null
            ordered_at: Date | string | null
            bitrefill: Kept | null
            updated_at: Date | string
          }
        >`
          SELECT p.id, p.checkout_id, p.account_id, p.voucher_name, p.package_value, p.currency, p.step, p.error, c.attempts, p.created_at, p.updated_at,
                 p.requested_mode, p.admitted, p.reference_price, p.draw, p.invoice_id, c.pay_tx, c.pay_amount, p.admit_tx, p.settle_tx,
                 CASE WHEN c.pay_tx IS NOT NULL THEN c.ordered_at END AS ordered_at, c.bitrefill
          FROM purchases p JOIN checkouts c ON c.id = p.checkout_id
          ${
            id
              ? sql`WHERE p.id = ${id} OR p.checkout_id = ${id}`
              : accountId
              ? sql`WHERE p.account_id = ${accountId}`
              : sql``
          }
          ORDER BY p.created_at DESC LIMIT ${ADMIN_LIST_LIMIT}`.pipe(
          Effect.map((rows) =>
            rows.map((r) => {
              const mode = r.admitted?.mode ?? r.requested_mode
              // Same as the customer's own view: the Draw's final price, else the admitted maximum, else the reference price.
              const paid = r.draw
                ? Number(r.draw.final_price)
                : r.step === "settled"
                ? Number(r.admitted?.max_price ?? r.reference_price)
                : undefined
              return new AdminPurchase({
                id: r.id,
                checkoutId: r.checkout_id,
                accountId: r.account_id,
                voucherName: r.voucher_name,
                value: r.package_value,
                ...(r.currency ? { currency: r.currency } : {}),
                step: r.step,
                ...(mode ? { mode } : {}),
                referencePrice: Number(r.reference_price),
                ...(r.admitted ? { maxPrice: Number(r.admitted.max_price) } : {}),
                ...(paid !== undefined ? { paid } : {}),
                ...(r.draw ? { cashback: Number(r.draw.cashback) } : {}),
                ...(r.error ? { error: r.error } : {}),
                attempts: r.attempts,
                ...(r.invoice_id ? { invoiceId: r.invoice_id } : {}),
                ...(r.pay_tx ? { payTx: r.pay_tx.signature } : {}),
                ...(r.pay_amount !== null ? { payAmount: Number(r.pay_amount) } : {}),
                ...(r.admit_tx ? { admitTx: r.admit_tx.signature } : {}),
                ...(r.settle_tx ? { settleTx: r.settle_tx.signature } : {}),
                createdAt: new Date(r.created_at).toISOString(),
                ...(r.ordered_at ? { paidAt: new Date(r.ordered_at).toISOString() } : {}),
                ...(r.bitrefill ? { bitrefillTimes: bitrefillTimes(r.bitrefill) } : {}),
                updatedAt: new Date(r.updated_at).toISOString()
              })
            })
          ),
          Effect.orDie
        )

      // ponytail: the 300 most recent customers, one get_account view each on every load; page it when there are more.
      const users = Effect.gen(function*() {
        const rows = yield* sql<{
          account_id: string
          first_seen: Date | string
          telegram_name: string | null
          purchases: number
          delivered: number
          spent: string | number
          cashback: string | number
          last_purchase_at: Date | string | null
          checkout_email: boolean
          bitrefill_connected: boolean
          privy_id: string | null
          logins: string | null
          created_with: string | null
          last_sign_in: Date | string | null
        }>`
          SELECT k.account_id, k.first_seen, k.privy_id, k.logins, k.created_with, k.last_sign_in, t.telegram_name, (e.account_id IS NOT NULL) AS checkout_email,
                 (b.account_id IS NOT NULL) AS bitrefill_connected,
                 count(p.id)::int AS purchases,
                 count(p.id) FILTER (WHERE p.step = 'settled')::int AS delivered,
                 coalesce(sum(coalesce((p.draw->>'final_price')::bigint, (p.admitted->>'max_price')::bigint, p.reference_price))
                   FILTER (WHERE p.step = 'settled'), 0) AS spent,
                 coalesce(sum((p.draw->>'cashback')::bigint) FILTER (WHERE p.step = 'settled'), 0) AS cashback,
                 max(p.created_at) AS last_purchase_at
          FROM known_accounts k
          LEFT JOIN purchases p ON p.account_id = k.account_id
          LEFT JOIN telegram_links t ON t.account_id = k.account_id
          LEFT JOIN checkout_emails e ON e.account_id = k.account_id
          LEFT JOIN bitrefill_connections b ON b.account_id = k.account_id
          GROUP BY k.account_id, t.telegram_name, e.account_id, b.account_id
          -- Buyers first, then accounts that deposited, then the newest sign-ups: signing in is free, so
          -- sign-ups that never deposited can't crowd the rest out.
          ORDER BY max(p.created_at) DESC NULLS LAST, EXISTS (SELECT 1 FROM balance_moves m WHERE m.account_id = k.account_id AND m.kind = 'deposit') DESC,
                   k.first_seen DESC
          LIMIT ${USERS_SHOWN}`.pipe(Effect.orDie)
        const accounts = yield* Effect.forEach(
          rows,
          (r) =>
            Effect.suspend(() => solana.customer(new PublicKey(r.account_id))).pipe(
              Effect.map((c) =>
                c
                  ? {
                    balance: c.balance,
                    per_purchase_limit: String(c.per_purchase_limit),
                    daily_limit: String(c.daily_limit)
                  }
                  : null
              ),
              Effect.orElseSucceed(() => undefined)
            ),
          { concurrency: 8 }
        )
        return rows.map((r, i) => {
          const a = accounts[i]
          const createdWith = unsealed<AdminLogin>(`created-with:${r.account_id}`, r.created_with)
          return new AdminUser({
            accountId: r.account_id,
            firstSeen: new Date(r.first_seen).toISOString(),
            ...(r.privy_id ? { privyId: r.privy_id } : {}),
            logins: (unsealed<ReadonlyArray<AdminLogin>>(`logins:${r.account_id}`, r.logins) ?? []).map((l) =>
              new AdminLogin(l)
            ),
            ...(createdWith ? { createdWith: new AdminLogin(createdWith) } : {}),
            ...(r.last_sign_in ? { lastSignIn: new Date(r.last_sign_in).toISOString() } : {}),
            // null from the contract: never deposited, so nothing held.
            ...(a === null
              ? { balance: 0 }
              : a
              ? { balance: Number(a.balance), perPurchaseLimit: a.per_purchase_limit, dailyLimit: a.daily_limit }
              : {}),
            ...(r.telegram_name ? { telegram: r.telegram_name } : {}),
            purchases: r.purchases,
            delivered: r.delivered,
            spent: Number(r.spent),
            cashback: Number(r.cashback),
            ...(r.last_purchase_at ? { lastPurchaseAt: new Date(r.last_purchase_at).toISOString() } : {}),
            checkoutEmail: r.checkout_email,
            bitrefillConnected: r.bitrefill_connected
          })
        })
      })

      // ponytail: one lock in memory, one process (ADR-0006). A save reads the current settings and writes them
      // back with its own fields changed; two saves at once must not both start from the same old copy.
      const retry = (id: string, by: string) =>
        retryPurchase(id).pipe(
          Effect.flatMap((at) =>
            alerts.admin({
              kind: "change",
              title: "Purchase retried",
              by,
              text: `pressed Retry now on a purchase. It goes on with ${STEP_WORDS[at] ?? at}.`,
              details: [["Purchase", id]],
              links: [{ label: "Purchase", page: purchasePage(id) }]
            })
          ),
          Effect.provideService(SqlClient.SqlClient, sql)
        )

      const upgradable = (address: string) =>
        Effect.gen(function*() {
          const at = yield* keyOf(address)
          const [b, pd] = yield* solana.accounts([at, solana.program.programData])
          const buffer = loaderAccount(b, 1)
          if (!buffer) return yield* new AdminInvalid({ message: `${address} isn't a program buffer` })
          const live = loaderAccount(pd, 3)
          if (!live) return yield* new AdminInvalid({ message: "The program isn't deployed" })
          return new AdminBuffer({
            address: at.toBase58(),
            hash: buildHash(buffer.build),
            size: buffer.build.length,
            authority: buffer.authority?.toBase58() ?? null,
            program: {
              hash: buildHash(live.build),
              upgradeAuthority: live.authority?.toBase58() ?? null,
              room: live.build.length
            }
          })
        }).pipe(Effect.catchTag("SolanaUnavailable", (e) => Effect.fail(new AdminInvalid({ message: e.message }))))

      const ownerTransaction = (by: string, action: OwnerAction) =>
        Effect.gen(function*() {
          if (!admins.has(by)) return yield* new NotFound()
          const config = yield* solana.config
          const p = solana.program
          const owner = config.owner
          const key = keyOf
          const usdc = (wallet: PublicKey) => getAssociatedTokenAddressSync(config.usdc_mint, wallet)
          // Opened, if it has none, at the owner's cost: the owner pays for its own transactions.
          const open = (wallet: PublicKey) =>
            createAssociatedTokenAccountIdempotentInstruction(owner, usdc(wallet), wallet, config.usdc_mint)
          const ix = (accounts: Readonly<Record<string, PublicKey>>, args: Readonly<Record<string, unknown>> = {}) =>
            p.instruction(action._tag, { owner, config: p.config, ...accounts }, args)
          const payout = (to: PublicKey, amount: number) =>
            ix({ vault: p.vault, vault_authority: p.vaultAuthority, to }, { amount: BigInt(amount) })

          let signer = owner
          let ixs: Array<TransactionInstruction>
          switch (action._tag) {
            case "set_paused":
              ixs = [ix({}, { paused: action.paused })]
              break
            case "set_cashback_cap":
              ixs = [
                ix({}, { fixed: action.fixed === null ? null : BigInt(action.fixed), reserve_bps: action.reserveBps })
              ]
              break
            case "set_repay_cap":
              ixs = [ix({}, { daily: BigInt(action.daily) })]
              break
            case "set_min_lucky_checkout":
              ixs = [ix({}, { amount: BigInt(action.amount) })]
              break
            case "fund_reserve":
              ixs = [ix({ from: usdc(owner), vault: p.vault }, { amount: BigInt(action.amount) })]
              break
            case "withdraw_reserve":
              ixs = [open(owner), payout(usdc(owner), action.amount)]
              break
            case "withdraw_proceeds":
              ixs = action.to === "payWallet"
                ? [payout(config.pay_wallet, action.amount)]
                : [open(owner), payout(usdc(owner), action.amount)]
              break
            // Only to what the panel showed, and only if it's ours: the owner's wallet checks the same before signing.
            case "fund_fee_payer":
              if (!solana.feePayer || action.to !== solana.feePayer.toBase58()) {
                return yield* new AdminInvalid({ message: `${action.to} isn't our fee payer` })
              }
              ixs = [
                SystemProgram.transfer({
                  fromPubkey: owner,
                  toPubkey: solana.feePayer,
                  lamports: BigInt(action.lamports)
                })
              ]
              break
            case "fund_pay_wallet":
              if (action.to !== config.pay_wallet.toBase58()) {
                return yield* new AdminInvalid({ message: `${action.to} isn't the Pay Wallet's USDC account` })
              }
              ixs = [
                createTransferCheckedInstruction(
                  usdc(owner),
                  config.usdc_mint,
                  config.pay_wallet,
                  owner,
                  BigInt(action.amount),
                  USDC_DECIMALS
                )
              ]
              break
            case "set_operator":
              ixs = [ix({}, { operator: yield* key(action.operator) })]
              break
            case "set_pay_wallet": {
              const wallet = yield* key(action.payWallet)
              ixs = [open(wallet), ix({ pay_wallet: usdc(wallet) })]
              break
            }
            case "propose_owner":
              ixs = [ix({}, { new_owner: action.newOwner === null ? null : yield* key(action.newOwner) })]
              break
            case "accept_owner":
              if (!config.pending_owner) return yield* new AdminInvalid({ message: "No new owner is proposed" })
              signer = config.pending_owner
              ixs = [p.instruction("accept_owner", { new_owner: signer, config: p.config })]
              break
            case "set_guardian":
              ixs = [ix({}, { guardian: action.guardian === null ? null : yield* key(action.guardian) })]
              break
            case "set_verifier":
              ixs = [
                ix(
                  { verifier: p.verifier },
                  { verifier: action.verifier === null ? null : yield* key(action.verifier) }
                )
              ]
              break
            case "upgrade": {
              const b = yield* upgradable(action.buffer)
              if (!b.program.upgradeAuthority) {
                return yield* new AdminInvalid({ message: "The program can no longer be upgraded" })
              }
              if (b.authority !== b.program.upgradeAuthority) {
                return yield* new AdminInvalid({
                  message: `The buffer's authority is ${
                    b.authority ?? "none"
                  }, not the upgrade authority ${b.program.upgradeAuthority}`
                })
              }
              if (b.size > b.program.room) {
                return yield* new AdminInvalid({
                  message: `The build needs ${
                    b.size - b.program.room
                  } more bytes than the program has: extend it first (deploy/README.md)`
                })
              }
              signer = new PublicKey(b.program.upgradeAuthority)
              ixs = [new TransactionInstruction({
                programId: LOADER,
                keys: [
                  { pubkey: p.programData, isSigner: false, isWritable: true },
                  { pubkey: p.id, isSigner: false, isWritable: true },
                  { pubkey: new PublicKey(b.address), isSigner: false, isWritable: true },
                  // The buffer's rent goes back to the upgrade authority.
                  { pubkey: signer, isSigner: false, isWritable: true },
                  { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
                  { pubkey: SYSVAR_CLOCK_PUBKEY, isSigner: false, isWritable: false },
                  { pubkey: signer, isSigner: true, isWritable: false }
                ],
                data: Buffer.from([3, 0, 0, 0])
              })]
              break
            }
          }
          // The owner's wallet pays and signs alone, so a wallet that adds its own checks before signing (Phantom) still works.
          return yield* solana.prepare(ixs, signer, { payer: signer })
        }).pipe(Effect.catchTag("SolanaUnavailable", (e) => Effect.fail(new AdminInvalid({ message: e.message }))))

      const sendOwner = (by: string, transaction: string) =>
        admins.has(by)
          ? solana.relay(transaction).pipe(
            Effect.map((o) => ({ signature: o.signature })),
            Effect.mapError((e) => new AdminInvalid({ message: e.message }))
          )
          : Effect.fail(new NotFound())

      const withdrawFees = (by: string, lamports: number, to?: string) =>
        Effect.gen(function*() {
          if (!admins.has(by)) return yield* new NotFound()
          const payer = solana.feePayer
          if (!payer) return yield* new AdminInvalid({ message: "SOLANA_FEE_PAYER_SECRET_KEY isn't set" })
          const [config, balance] = yield* Effect.all([solana.config, solana.balance(payer)])
          const dest = to === undefined ? config.owner : yield* keyOf(to)
          const room = balance - FEE_PAYER_KEEPS
          if (BigInt(lamports) > room) {
            return yield* new AdminInvalid({
              message: `The fee payer keeps ${solText(FEE_PAYER_KEEPS)} for its own fees: ${
                room > 0n ? `up to ${solText(room)}` : "nothing to withdraw"
              }`
            })
          }
          const out = yield* solana.send(
            [SystemProgram.transfer({ fromPubkey: payer, toPubkey: dest, lamports: BigInt(lamports) })],
            [],
            () => Effect.void
          )
          yield* alerts.admin({
            kind: "change",
            title: "SOL out of the fee payer",
            by,
            text: `withdrew ${solText(lamports)} from the fee payer to ${
              to === undefined ? "the owner" : "another wallet, which the owner signed for"
            }.`,
            details: [["To", dest.toBase58()], ["Transaction", out.signature]],
            links: [{ label: "Transaction", tx: out.signature }]
          })
          return { signature: out.signature }
        }).pipe(
          Effect.catchTags({
            SolanaUnavailable: (e) => Effect.fail(new AdminInvalid({ message: e.message })),
            ProgramRejected: (e) => Effect.fail(new AdminInvalid({ message: e.message }))
          })
        )

      // Withdrawals to another wallet, waiting for the owner's signature: kept here only (one server process), each sent
      // once. A restart forgets them, and the admin asks again.
      const waiting = new Map<
        string,
        { by: string; w: AdminWithdrawTo; message: Buffer; owner: string; until: number }
      >()

      const withdrawRequest = (by: string, w: AdminWithdrawTo) =>
        Effect.gen(function*() {
          if (!admins.has(by)) return yield* new NotFound()
          const to = yield* keyOf(w.to)
          const fee = w._tag === "feePayer"
          const name = fee ? "the fee payer" : "the Pay Wallet"
          const from = fee ? solana.feePayer : solana.payWallet
          if (!from) {
            return yield* new AdminInvalid({
              message: `${fee ? "SOLANA_FEE_PAYER_SECRET_KEY" : "SOLANA_PAY_WALLET_SECRET_KEY"} isn't set`
            })
          }
          if (to.equals(from)) return yield* new AdminInvalid({ message: `That's ${name} itself` })
          const [config, there, balance] = yield* Effect.all([
            solana.config,
            solana.account(to),
            fee ? solana.balance(from) : Effect.succeed(0n)
          ])
          // A wallet is an address nobody has used yet, or one the System Program keeps. A token account (an exchange's
          // deposit address can be one) or a program's account would hold the money where no wallet reaches it.
          if (there && !there.owner.equals(SystemProgram.programId)) {
            return yield* new AdminInvalid({
              message: `${w.to} isn't a wallet: another program keeps it. Paste the wallet's own address.`
            })
          }
          if (fee && BigInt(w.lamports) > balance - FEE_PAYER_KEEPS) {
            return yield* new AdminInvalid({
              message: `The fee payer keeps ${solText(FEE_PAYER_KEEPS)} for its own fees: ${
                balance > FEE_PAYER_KEEPS ? `up to ${solText(balance - FEE_PAYER_KEEPS)}` : "nothing to withdraw"
              }`
            })
          }
          const now = Date.now()
          for (const [id, p] of waiting) if (p.until < now) waiting.delete(id)
          if (waiting.size >= WITHDRAWALS_WAITING) {
            return yield* new AdminInvalid({
              message: "Too many withdrawals are waiting for the owner. Try in 10 minutes."
            })
          }
          const id = randomUUID()
          const until = now + WITHDRAW_SIGN_WITHIN
          // What the owner's wallet shows before it signs: everything that decides where the money goes.
          const message = [
            `Luckout: withdraw from ${name}`,
            "",
            `Amount: ${fee ? solText(w.lamports) : `${usdText(w.amount)} USDC`}`,
            `From: ${from.toBase58()}`,
            `To: ${to.toBase58()}`,
            `Program: ${solana.program.id.toBase58()} (${solana.cluster})`,
            `Asked by: ${by}`,
            `Sign by: ${new Date(until).toISOString()}`,
            `Request: ${id}`
          ].join("\n")
          waiting.set(id, { by, w, message: Buffer.from(message), owner: config.owner.toBase58(), until })
          return { id, message }
        }).pipe(Effect.catchTag("SolanaUnavailable", (e) => Effect.fail(new AdminInvalid({ message: e.message }))))

      const withdrawApproved = (by: string, id: string, signature: string) =>
        Effect.gen(function*() {
          if (!admins.has(by)) return yield* new NotFound()
          const p = waiting.get(id)
          if (!p || p.by !== by) {
            return yield* new AdminInvalid({ message: "That withdrawal isn't waiting any more. Ask again." })
          }
          // Once, whatever comes of it: a wrong signature means asking again, never trying another.
          waiting.delete(id)
          if (Date.now() > p.until) return yield* new AdminInvalid({ message: "That withdrawal expired. Ask again." })
          const config = yield* solana.config
          if (config.owner.toBase58() !== p.owner) {
            return yield* new AdminInvalid({ message: "The program's owner changed since. Ask again." })
          }
          if (!signedBy(config.owner, p.message, Buffer.from(signature, "base64"))) {
            return yield* new AdminInvalid({ message: "That isn't the owner's signature on this withdrawal." })
          }
          return p.w
        }).pipe(Effect.catchTag("SolanaUnavailable", (e) => Effect.fail(new AdminInvalid({ message: e.message }))))

      const alertLine = (by: string, role: "feePayer" | "payWallet", below: number) =>
        setAlertLine(role === "feePayer" ? "feePayer" : "float", below, by).pipe(
          Effect.andThen(alerts.admin({
            kind: "change",
            title: "Alert line changed",
            by,
            text: role === "feePayer"
              ? `set the fee payer's low-balance alert to ${
                solText(below)
              }. You'll hear from me when it drops below that.`
              : `set the Pay Wallet's low-balance alert to ${
                usdText(below)
              }. You'll hear from me when it drops below that.`,
            links: [{ label: "Admin", page: "/admin" }]
          })),
          Effect.provideService(SqlClient.SqlClient, sql)
        )

      // Only a checkout whose payment landed and whose card Bitrefill didn't deliver; marking it again replaces the record.
      const claimed = (id: string, tx: string, by: string) =>
        Effect.gen(function*() {
          if (!isSignature(tx)) return yield* new AdminInvalid({ message: "That isn't a Solana transaction signature" })
          const [row] = yield* sql<{ invoice_id: string | null }>`
            UPDATE checkouts SET claimed_tx = ${tx}, claimed_at = now(), claimed_by = ${by}, claimed_from = NULL, refund_short = NULL
            WHERE id = ${id} AND pay_tx IS NOT NULL AND EXISTS (SELECT 1 FROM purchases WHERE checkout_id = ${id} AND step = 'failed')
            RETURNING invoice_id`.pipe(Effect.orDie)
          if (!row) return yield* new NotFound()
          yield* alerts.admin({
            kind: "change",
            title: "Refund marked received",
            by,
            text: "marked Bitrefill's refund for a failed card as received.",
            details: [["Checkout", id], ["Bitrefill invoice", row.invoice_id ?? "?"], ["Refund", tx]],
            links: [{ label: "Purchase", page: purchasePage(id) }, { label: "Refund", tx }]
          })
        })

      // The server's mark or an admin's: either way its transfer is noted as not this checkout's refund, so the watch
      // (Monitor.ts: refundWatch) never takes it for this one again, and the checkout is owed its refund once more.
      const unclaimed = (id: string, by: string) =>
        Effect.gen(function*() {
          const [row] = yield* sql<{ invoice_id: string | null; tx: string }>`
            UPDATE checkouts c SET not_refunds = array_append(c.not_refunds, o.claimed_tx), claimed_tx = NULL, claimed_at = NULL, claimed_by = NULL, claimed_from = NULL, refund_short = NULL
            FROM (SELECT id, claimed_tx FROM checkouts WHERE id = ${id} AND claimed_tx IS NOT NULL) o
            WHERE c.id = o.id
            RETURNING c.invoice_id, o.claimed_tx AS tx`.pipe(Effect.orDie)
          if (!row) return yield* new NotFound()
          yield* alerts.admin({
            kind: "change",
            title: "Refund mark cleared",
            by,
            text:
              "said a transfer isn't Bitrefill's refund for a failed card after all, so the card is owed its refund again.",
            details: [["Checkout", id], ["Bitrefill invoice", row.invoice_id ?? "?"], ["Not the refund", row.tx]],
            links: [{ label: "Purchase", page: purchasePage(id) }, { label: "Transaction", tx: row.tx }]
          })
        })

      return Admin.of({
        isAdmin: (a) => admins.has(a),
        claimed,
        unclaimed,
        overview,
        purchases: purchaseList,
        users,
        setSales: sales.setOpen,
        retry,
        ownerTransaction,
        sendOwner,
        withdrawFees,
        withdrawRequest,
        withdrawApproved,
        setAlertLine: alertLine,
        buffer: (by, address) => admins.has(by) ? upgradable(address) : Effect.fail(new NotFound())
      })
    })
  )
}
