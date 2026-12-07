import { REFUND_DUE_DAYS } from "@luckout/api"
import { Effect, Layer, Option, Schedule, Schema, Semaphore } from "effect"
import { SqlClient } from "effect/sql"
import { PublicKey } from "@solana/web3.js"
import { type Alert, Alerts, purchasePage } from "./Alerts.ts"
import { Bitrefill, refundWord } from "./Bitrefill.ts"
import { type Ran, Solana } from "./Solana.ts"
import { OPEN_STEPS, usd } from "./Purchases.ts"
import { SealKey, unsealWith } from "./Seal.ts"
import { readSetting, writeSetting } from "./Settings.ts"

const SOL = 1_000_000_000n
/**
 * Below these the owner hears of it (the admin panel shows the same lines), until an admin sets lines of their own
 * (`alertLines`). Production keeps the full lines; staging runs on a fraction, so it sets GAS_ALERT_PERCENT.
 */
const PERCENT = BigInt(process.env.GAS_ALERT_PERCENT || 100)
export const LOW_LINES = {
  /** The fee payer pays every fee and rent (Customer, Checkout and Randomness accounts, MagicBlock's fees): 0.5 SOL, a few days of it. */
  feePayer: SOL / 2n * PERCENT / 100n,
  /** The Pay Wallet's float pays Bitrefill until `settle` repays it, and advances cover what it lacks: about a busy hour of cards. */
  float: 100_000_000n * PERCENT / 100n
} as const
const AlertLines = Schema.Struct({ feePayer: Schema.optional(Schema.Int), float: Schema.optional(Schema.Int) })
/** The alert lines in use: those an admin set in the panel, else LOW_LINES. */
export const alertLines = Effect.map(readSetting("alert_lines", AlertLines, {}), (s) => ({
  feePayer: s.feePayer === undefined ? LOW_LINES.feePayer : BigInt(s.feePayer),
  float: s.float === undefined ? LOW_LINES.float : BigInt(s.float)
}))
/** Admin `by` moves one alert line: lamports for the fee payer, micro-USDC for the float. */
export const setAlertLine = (key: keyof typeof LOW_LINES, below: number, by: string) =>
  Effect.flatMap(
    readSetting("alert_lines", AlertLines, {}),
    (saved) => writeSetting("alert_lines", AlertLines, { ...saved, [key]: below }, by)
  )
/**
 * Customer transactions the fee payer pays for in a UTC day, across every account, before the owner hears of it: far
 * above real use. Each account has its own limit (SOLANA_DAILY_COSIGNS); many new accounts at once can still add up.
 */
export const COSIGN_ALERT = 2_000
const solText = (lamports: bigint) => `${Number(lamports) / 1e9} SOL`
/**
 * A low-balance alert is said when an account drops under its line, then once a day while it stays there. When each
 * was last said is kept in the database, so a restart or a deploy doesn't say it again; back over its line, the next
 * drop is news again.
 */
const LOW_REPEAT_MS = 24 * 60 * 60_000
const LowSaid = Schema.Record(Schema.String, Schema.Number)

// Said and cleared one at a time: the minute's check and one an admin's money move starts may run together.
const lowLock = Semaphore.makeUnsafe(1)

/** Says `alert` on the drop under the line, then once a day while it lasts (LOW_REPEAT_MS); `back` once it's over. */
const low = (key: string, under: boolean, alert: Alert, back?: Alert) =>
  lowLock.withPermits(1)(Effect.gen(function*() {
    const alerts = yield* Alerts
    const said = yield* readSetting("low_balances", LowSaid, {})
    const at = said[key]
    const now = Date.now()
    if (under && (at === undefined || now - at > LOW_REPEAT_MS)) {
      yield* alerts.admin(alert)
      yield* writeSetting("low_balances", LowSaid, { ...said, [key]: now }, "server")
    } else if (!under && at !== undefined) {
      const { [key]: _, ...rest } = said
      yield* writeSetting("low_balances", LowSaid, rest, "server")
      if (back) yield* alerts.admin(back)
    }
  }))

/**
 * The fee payer's SOL, the Pay Wallet's float and today's repay cap, against their lines. The Monitor runs it every
 * minute (BALANCES_EVERY), and the server again as soon as an admin's Fund or withdrawal lands, so a top-up is
 * confirmed in seconds.
 */
export const checkBalances = Effect.gen(function*() {
  const solana = yield* Solana
  const lines = yield* alertLines
  if (solana.feePayer) {
    const has = yield* solana.balance(solana.feePayer)
    const address = solana.feePayer.toBase58()
    yield* low(
      "feePayer",
      has < lines.feePayer,
      {
        kind: "warning",
        title: "The fee payer is running low",
        text: `It has ${solText(has)} left, under your ${
          solText(lines.feePayer)
        } line. When it runs out, deposits, purchases and Draws stop.`,
        todo: "Send it some SOL (Fund it in Admin).",
        details: [["Fee payer", address]],
        links: [{ label: "Fund it", page: "/admin" }, { label: "Solscan", account: address }]
      },
      {
        kind: "resolved",
        title: "The fee payer is topped up",
        text: `It has ${solText(has)}, over your ${solText(lines.feePayer)} line again.`
      }
    )
  }
  const config = yield* solana.config
  const float = yield* solana.account(config.pay_wallet)
  const usdc = float ? float.data.readBigUInt64LE(64) : 0n
  yield* low(
    "float",
    usdc < lines.float,
    {
      kind: "warning",
      title: "The Pay Wallet is running low",
      text: `Its float is down to ${usd(usdc)}, under your ${
        usd(lines.float)
      } line. Checkouts then pay Bitrefill partly from their own money until today's repay cap fills, and after that they wait.`,
      todo: "Top up the Pay Wallet (Fund it in Admin).",
      details: [["Pay Wallet", config.pay_wallet.toBase58()]],
      links: [{ label: "Fund it", page: "/admin" }, { label: "Solscan", account: config.pay_wallet.toBase58() }]
    },
    {
      kind: "resolved",
      title: "The Pay Wallet is topped up",
      text: `Its float is ${usd(usdc)}, over your ${usd(lines.float)} line again.`
    }
  )
  // `settle` repays the float, and advances top it up, only up to the owner's daily cap: past it, the float runs down
  // while Proceeds grow, and checkouts the float can't cover wait.
  const today = BigInt(Math.floor(Date.now() / 86_400_000))
  const repaid = config.repay_day === today ? config.repaid_today : 0n
  yield* low(
    "repayCap",
    config.repay_daily_cap > 0n && repaid * 5n >= config.repay_daily_cap * 4n,
    {
      kind: "warning",
      title: "Today's repay cap is nearly used",
      text: `Repayments and advances to the Pay Wallet reached ${usd(repaid)} of the ${
        usd(config.repay_daily_cap)
      } daily cap. Past it, checkouts the float can't cover wait.`,
      todo: "If today is busy, raise the repay cap in Admin.",
      links: [{ label: "Admin", page: "/admin" }]
    }
  )
})

/** How often the balances are read: three small RPC reads. */
export const BALANCES_EVERY = "1 minute"

/** Told again this often while a refund overdue (REFUND_DUE_DAYS) still hasn't come. */
const REFUND_REMIND_DAYS = 7
/**
 * Bitrefill may keep a fee. Once it says an invoice's failed orders are refunded, a transfer of at least this share of
 * what it owes (percent) is taken for that invoice's refund, and the shortfall recorded.
 */
export const SHORT_REFUND_PERCENT = 80n
/** Transactions on the Pay Wallet's USDC account read in one pass, at most. */
// ponytail: past this many since the last look, the newest are read and the older skipped; page with `before` if it ever happens.
const SCAN_LIMIT = 1_000

/**
 * Where the refund watch stopped: every transaction on the Pay Wallet's USDC account after the payment of the checkout
 * paid at `since` (ms), up to `signature`, has been looked at.
 */
const Scanned = Schema.NullOr(Schema.Struct({ signature: Schema.String, since: Schema.Number }))

const time = (t: Date | string) => new Date(t).getTime()

/**
 * Checkouts whose undelivered cards Bitrefill owes us for, with no refund recorded yet, oldest payment first: where we
 * paid, and what the refund should be. That's the whole invoice when every card failed, else the failed cards' prices
 * (never more than the invoice).
 */
const owedRefunds = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  sql<{
    id: string
    invoice_id: string | null
    pay_to: string | null
    pay_sig: string
    ordered_at: Date | string
    not_refunds: ReadonlyArray<string>
    invoice_token: string | null
    bitrefill_refunded_at: Date | string | null
    owed: string
  }>`
    SELECT c.id, c.invoice_id, c.pay_to, c.pay_tx->>'signature' AS pay_sig, c.ordered_at, c.not_refunds, c.invoice_token, c.bitrefill_refunded_at,
           (CASE WHEN bool_and(p.step = 'failed') THEN COALESCE(c.pay_amount, sum(p.reference_price))
                 ELSE LEAST(sum(p.reference_price) FILTER (WHERE p.step = 'failed'), COALESCE(c.pay_amount, sum(p.reference_price))) END)::bigint::text AS owed
    FROM checkouts c JOIN purchases p ON p.checkout_id = c.id
    WHERE c.pay_tx IS NOT NULL AND c.claimed_tx IS NULL AND c.ordered_at IS NOT NULL
    GROUP BY c.id HAVING bool_or(p.step = 'failed')
    ORDER BY c.ordered_at, c.id`.pipe(Effect.orDie))

/**
 * USDC a landed transaction brought the Pay Wallet from outside, and who sent it (the owner of the USDC account it came
 * from), if it could be a refund: not from the Vault (a settlement's repayment, an advance), not signed by `ours` (the
 * Pay Wallet's own payments and refunds, the owner's top-ups), and more than it took out.
 */
export const receiptOf = (
  ran: Ran,
  accounts: { readonly payWallet: PublicKey; readonly vault: PublicKey; readonly mint: PublicKey },
  ours: ReadonlyArray<PublicKey>
) => {
  if (ran.error || ran.time === undefined) return undefined
  if (ran.signers?.some((k) => ours.some((o) => o.equals(k)))) return undefined
  const usdc = (ran.tokens ?? []).filter((t) => t.mint.equals(accounts.mint))
  if (usdc.some((t) => t.account.equals(accounts.vault) && t.change < 0n)) return undefined
  const amount = usdc.find((t) => t.account.equals(accounts.payWallet))?.change ?? 0n
  if (amount <= 0n) return undefined
  const from = usdc.filter((t) => t.change < 0n).sort((a, b) => a.change < b.change ? -1 : 1)[0]
  return { amount, sender: from?.owner?.toBase58(), time: ran.time }
}

/**
 * Bitrefill's own word on each refund owed: its invoice, read on the refund watch's pass and kept for the admin panel
 * (without emails). When it first says the failed orders are refunded is kept too: from then on refundWatch takes a
 * refund a little short of what's owed for it, and refundReminders says so if nothing came within a day. An invoice it
 * can't read is logged, and the rest are still read.
 */
export const invoiceWord = Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  const bitrefill = yield* Bitrefill
  const key = yield* SealKey
  if (Option.isNone(key)) return
  for (const c of yield* owedRefunds) {
    const { invoice_id: invoiceId, invoice_token: sealed } = c
    if (!invoiceId || !sealed) continue
    yield* Effect.suspend(() => bitrefill.invoice(invoiceId, String(unsealWith(key.value, `invoice:${c.id}`, sealed))))
      .pipe(
        Effect.flatMap((
          { recipients: _, ...kept }
        ) => sql`UPDATE checkouts SET bitrefill = ${JSON.stringify(kept)}::jsonb,
              bitrefill_refunded_at = ${
                refundWord(kept) === "yes" ? sql`COALESCE(bitrefill_refunded_at, now())` : sql`bitrefill_refunded_at`
              }
            WHERE id = ${c.id}`),
        Effect.catchCause((cause) =>
          Effect.logWarning(`monitor: couldn't read Bitrefill's invoice ${invoiceId}`, cause)
        )
      )
  }
})

/**
 * Finds Bitrefill's refunds by itself (the owner's call: Bitrefill refunds a failed invoice to the address that paid it,
 * the Pay Wallet's USDC account). Runs only while a refund is owed, and reads only the transactions on that account
 * since its last look, so it costs a few RPC calls a pass.
 *
 * The rule: a transfer is a checkout's refund when its amount is exactly what Bitrefill owes that checkout (owedRefunds)
 * and it landed after our payment; or, once Bitrefill says it refunded the invoice (invoiceWord), a little less
 * (SHORT_REFUND_PERCENT: a fee), when no checkout is owed exactly that. Each transfer goes to one checkout, oldest
 * transfer first: among the checkouts it fits, the one we paid at the sender's address, else the oldest. From the
 * address we paid it's sure; from any other it's recorded as unsure, and the alert asks an admin to check it. A transfer
 * an admin cleared from a checkout is never taken for that checkout again. Any other refund (a bigger fee, a partial
 * refund Bitrefill hasn't said) isn't matched: the reminder below asks an admin to look, and they mark it by hand.
 */
export const refundWatch = Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  const solana = yield* Solana
  const alerts = yield* Alerts
  const owed = yield* owedRefunds
  const oldest = owed[0]
  if (!oldest) return

  // Look: from where the last look stopped, if it started early enough, else from the oldest payment still owed a refund.
  const config = yield* solana.config
  const last = yield* readSetting("refund_watch", Scanned, null)
  const from = last && last.since <= time(oldest.ordered_at)
    ? last
    : { signature: oldest.pay_sig, since: time(oldest.ordered_at) }
  const fresh = (yield* solana.signatures(config.pay_wallet, SCAN_LIMIT, from.signature)).reverse()
  let seen = from.signature
  for (const signature of fresh) {
    const ran = yield* solana.landed(signature)
    // Listed but not readable yet: the next pass starts here.
    if (!ran) break
    const r = receiptOf(ran, { payWallet: config.pay_wallet, vault: config.vault, mint: config.usdc_mint }, [
      config.owner,
      ...(solana.payWallet ? [solana.payWallet] : [])
    ])
    if (r) {
      yield* sql`INSERT INTO pay_wallet_receipts (signature, amount, sender, landed_at)
                 VALUES (${signature}, ${Number(r.amount)}, ${r.sender ?? null}, ${new Date(
                   r.time * 1000
                 )}) ON CONFLICT DO NOTHING`.pipe(Effect.orDie)
    }
    seen = signature
  }
  yield* writeSetting("refund_watch", Scanned, { signature: seen, since: from.since }, "server")

  // Match: each transfer no checkout has taken yet, oldest first.
  const receipts = yield* sql<{ signature: string; amount: string; sender: string | null; landed_at: Date | string }>`
    SELECT signature, amount::text AS amount, sender, landed_at FROM pay_wallet_receipts r
    WHERE landed_at >= ${new Date(
      time(oldest.ordered_at)
    )} AND NOT EXISTS (SELECT 1 FROM checkouts WHERE claimed_tx = r.signature)
    ORDER BY landed_at, signature`.pipe(Effect.orDie)
  const open = [...owed]
  for (const r of receipts) {
    const got = BigInt(r.amount)
    const fits = (short: boolean) =>
      open.filter((c) => {
        if (time(c.ordered_at) > time(r.landed_at) || c.not_refunds.includes(r.signature)) return false
        const owes = BigInt(c.owed)
        return short
          ? c.bitrefill_refunded_at !== null && got < owes && got * 100n >= owes * SHORT_REFUND_PERCENT
          : got === owes
      })
    const exact = fits(false)
    const pool = exact.length > 0 ? exact : fits(true)
    const c = pool.find((c) => c.pay_to !== null && c.pay_to === r.sender) ?? pool[0]
    if (!c) continue
    open.splice(open.indexOf(c), 1)
    const short = BigInt(c.owed) - got
    // Not over an admin's mark made meanwhile.
    const [taken] = yield* sql`
      UPDATE checkouts SET claimed_tx = ${r.signature}, claimed_at = now(), claimed_by = 'server', claimed_from = ${r.sender},
        refund_short = ${short > 0n ? Number(short) : null}
      WHERE id = ${c.id} AND claimed_tx IS NULL RETURNING id`.pipe(Effect.orDie)
    if (!taken) continue
    const fee = short > 0n
      ? ` That's ${usd(short)} less than the ${
        usd(BigInt(c.owed))
      } owed: Bitrefill says it refunded, so the rest counts as its fee.`
      : ""
    const about = {
      details: [
        ["Checkout", c.id],
        ["Bitrefill invoice", c.invoice_id ?? "?"],
        ["Refund", r.signature],
        ...(r.sender ? [["From", r.sender] as const] : [])
      ],
      links: [{ label: "Purchase", page: purchasePage(c.id) }, { label: "Transaction", tx: r.signature }]
    } as const
    yield* alerts.admin(
      c.pay_to !== null && c.pay_to === r.sender
        ? {
          kind: "resolved",
          title: "Bitrefill's refund arrived",
          text: `${
            usd(got)
          } for a failed card is back in the Pay Wallet, from the address we paid.${fee} Nothing to do.`,
          ...about
        }
        : {
          kind: "warning",
          title: "A refund may have arrived",
          text: `${
            usd(got)
          } reached the Pay Wallet that looks like Bitrefill's refund for a failed card, but it came from ${
            r.sender ? "an address we didn't pay" : "an address we can't tell"
          }.${fee}`,
          todo: "Check the transaction. If it isn't the refund, clear the mark on the purchase in Admin.",
          ...about
        }
    )
  }
})

/**
 * Once a refund is REFUND_DUE_DAYS late, the admins are told to ask Bitrefill support for it, and again every
 * REFUND_REMIND_DAYS while it still hasn't come. A day after Bitrefill said it refunded the invoice (invoiceWord) with
 * nothing matching here, they're told once that it went somewhere else, and the weekly reminder goes on from there. When
 * each was last said is kept on the checkout, so a restart doesn't say it again.
 */
export const refundReminders = Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  const alerts = yield* Alerts
  for (const c of yield* owedRefunds) {
    const [due] = yield* sql<{ elsewhere: boolean | null }>`
      UPDATE checkouts SET refund_reminded_at = now()
      WHERE id = ${c.id} AND claimed_tx IS NULL AND (
        (ordered_at < now() - make_interval(days => ${REFUND_DUE_DAYS})
          AND (refund_reminded_at IS NULL OR refund_reminded_at < now() - make_interval(days => ${REFUND_REMIND_DAYS})))
        OR (bitrefill_refunded_at < now() - interval '1 day'
          AND (refund_reminded_at IS NULL OR refund_reminded_at < bitrefill_refunded_at + interval '1 day')))
      RETURNING bitrefill_refunded_at < now() - interval '1 day' AS elsewhere`.pipe(Effect.orDie)
    if (!due) continue
    const about = {
      details: [["Checkout", c.id], ["Bitrefill invoice", c.invoice_id ?? "?"], ["Our payment", c.pay_sig]],
      links: [{ label: "Purchase", page: purchasePage(c.id) }, { label: "Our payment", tx: c.pay_sig }]
    } as const
    yield* alerts.admin(
      due.elsewhere
        ? {
          kind: "urgent",
          title: "Bitrefill's refund went missing",
          text: `Bitrefill says it refunded ${
            usd(Number(c.owed))
          } for a failed card over a day ago, but nothing matching reached the Pay Wallet.`,
          todo:
            "Ask Bitrefill support where they sent it, naming the invoice (deploy/RUNBOOK.md). I'll remind you weekly until it's in.",
          ...about
        }
        : {
          kind: "warning",
          title: "Bitrefill's refund is late",
          text: `${
            usd(Number(c.owed))
          } for a failed card hasn't come back to the Pay Wallet ${REFUND_DUE_DAYS} days after we paid.`,
          todo:
            "Ask Bitrefill support for it, naming the invoice (deploy/RUNBOOK.md). I'll remind you weekly until it's in.",
          ...about
        }
    )
  }
})

/** Every 10 minutes (the balances every minute), the things that quietly stop purchases if nobody notices. */
export const Monitor = Layer.effectDiscard(
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const solana = yield* Solana
    const alerts = yield* Alerts

    // Each check stands alone: one that fails (say, an RPC read that times out) is logged, and the rest still run.
    const section = <E, R>(name: string, body: Effect.Effect<void, E, R>) =>
      body.pipe(Effect.catchCause((cause) => Effect.logError(`monitor: the ${name} check failed`, cause)))

    // Reads only our database, so it runs first: an RPC outage is exactly when purchases stall.
    const purchases = Effect.gen(function*() {
      const [r] = yield* sql<{ stuck: number; late: number; owed: number }>`
        SELECT count(*) FILTER (WHERE step = 'stuck')::int AS stuck,
               count(*) FILTER (WHERE step IN ${
                 sql.in(OPEN_STEPS)
               } AND created_at < now() - interval '15 minutes')::int AS late,
               count(*) FILTER (WHERE refund_pending > 0 AND refund_paid_at IS NULL AND updated_at < now() - interval '1 hour')::int AS owed
        FROM purchases`
      if (r && r.stuck > 0) {
        yield* alerts.admin({
          kind: "urgent",
          title: r.stuck === 1 ? "A purchase is stuck" : `${r.stuck} purchases are stuck`,
          text: "The server gave up on them after many tries, so their customers wait for a card or a refund.",
          todo: "Open Purchases, read the error, then press Retry now (deploy/RUNBOOK.md has each case).",
          links: [{ label: "Stuck purchases", page: "/admin/purchases?q=stuck" }]
        })
      }
      if (r && r.late > 0) {
        yield* alerts.admin({
          kind: "warning",
          title: "Purchases are slow",
          text: `${r.late === 1 ? "1 purchase isn't" : `${r.late} purchases aren't`} finished after 15 minutes.`,
          todo: "Usually Bitrefill or Solana is slow and it clears by itself. If this repeats, look at Purchases.",
          links: [{ label: "Purchases", page: "/admin/purchases" }]
        })
      }
      // A customer's money (ADR-0016): the Pay Wallet pays it as soon as it holds it, so an hour means it's short.
      if (r && r.owed > 0) {
        yield* alerts.admin({
          kind: "urgent",
          title: "Customers are waiting for refunds",
          text: `${
            r.owed === 1 ? "A failed card's refund has" : `${r.owed} failed cards' refunds have`
          } waited over an hour: the Pay Wallet doesn't hold enough to pay.`,
          todo: "Top up the Pay Wallet, or get Bitrefill's refund in (deploy/RUNBOOK.md).",
          links: [{ label: "Fund it", page: "/admin" }]
        })
      }
    })

    const cosigns = Effect.gen(function*() {
      const today = yield* solana.cosignsToday
      const total = today.reduce((sum, [, n]) => sum + n, 0)
      const [busiest, most] = today.reduce<readonly [string, number]>((a, b) => b[1] > a[1] ? b : a, ["", 0])
      yield* low(
        "cosigns",
        total >= COSIGN_ALERT,
        {
          kind: "security",
          title: "Unusually many free transactions",
          text:
            `The fee payer paid for ${total} customer transactions today (UTC), across ${today.length} accounts. The most, ${most}, were for one account.`,
          todo: "Check that account: it may be using up our SOL on purpose.",
          details: [["Busiest account", busiest]],
          links: [
            { label: "Their purchases", page: `/admin/purchases?account=${encodeURIComponent(busiest)}` },
            { label: "Solscan", account: busiest }
          ]
        }
      )
    })

    // The Vault must hold at least what the program owes: customers' Balances, the reserve, the Proceeds, and what open
    // Checkouts debited and haven't paid out, less what they advanced to the Pay Wallet (ADR-0016; refunds owed for those
    // are the Pay Wallet's to pay). Below it, customers' money is gone (a bug or an attack). Balances aren't
    // summed onchain, so this sums every customer we know of (Db: known_accounts) and every open Checkout. Missing ones
    // only make the debt look smaller, never a false alarm.
    // ponytail: every customer read every 10 minutes, 100 to a call; keep an onchain total when there are hundreds of thousands.
    const solvency = Effect.gen(function*() {
      const config = yield* solana.config
      const [known, open] = yield* Effect.all([
        sql<{ account_id: string }>`SELECT account_id FROM known_accounts`.pipe(Effect.orDie),
        sql<
          { address: string }
        >`SELECT address FROM checkouts WHERE address IS NOT NULL AND step NOT IN ('done', 'rejected')`.pipe(
          Effect.orDie
        )
      ])
      const wallets = known.flatMap((r) => {
        try {
          return [new PublicKey(r.account_id)]
        } catch {
          return []
        }
      })
      const [vault, customers, checkouts] = yield* Effect.all([
        solana.account(config.vault),
        Effect.forEach(wallets, (w) => solana.customer(w), { concurrency: 4 }),
        Effect.forEach(open, (c) => solana.checkout(new PublicKey(c.address)), { concurrency: 4 })
      ])
      const held = vault ? vault.data.readBigUInt64LE(64) : 0n
      const balances = customers.reduce((sum, c) => sum + (c?.balance ?? 0n), 0n)
      const inFlight = checkouts.reduce(
        (sum, co) =>
          sum + (co?.cards ?? []).reduce((s, card) =>
            s + (card.status.kind === "Pending"
              ? card.max_price
              : card.status.kind === "Drawing"
              ? card.max_price - card.reference_price
              : 0n), 0n),
        0n
      )
      const owed = balances + config.free_reserve + config.locked_reserve + config.proceeds + inFlight - config.advanced
      if (held < owed) {
        yield* alerts.admin({
          kind: "urgent",
          title: "The Vault holds less than it owes",
          text: `It holds ${
            usd(held)
          }, but customers' Balances, the reserve, the Proceeds and open checkouts add up to ${
            usd(owed)
          }. Customers' money may be gone, through a bug or an attack.`,
          todo: "Pause the program in Admin now, then investigate.",
          details: [
            ["Balances", usd(balances)],
            ["Reserve and Proceeds", usd(config.free_reserve + config.locked_reserve + config.proceeds)],
            ["Open checkouts", usd(inFlight)],
            ["Less advanced", usd(config.advanced)],
            ["Vault", config.vault.toBase58()]
          ],
          links: [{ label: "Admin", page: "/admin" }, { label: "Vault", account: config.vault.toBase58() }]
        })
      }
    })

    // A Draw waits only for MagicBlock (about a second, or a new request after two minutes); one still unfinished after
    // ten minutes needs a look.
    const draws = Effect.gen(function*() {
      const [r] = yield* sql<
        { n: number }
      >`SELECT count(*)::int AS n FROM checkouts WHERE step = 'draw' AND updated_at < now() - interval '10 minutes'`
        .pipe(Effect.orDie)
      if (r && r.n > 0) {
        yield* alerts.admin({
          kind: "warning",
          title: "Draws are stuck",
          text: `${
            r.n === 1 ? "A checkout has" : `${r.n} checkouts have`
          } waited over 10 minutes for a Draw. MagicBlock usually answers in a second.`,
          todo: "The server keeps asking. If this repeats, check MagicBlock's status.",
          links: [{ label: "Purchases", page: "/admin/purchases" }]
        })
      }
    })

    // A settlement waits only for the chain and, while the owner has named one, the verifier (ADR-0018). Ten minutes means
    // one of them is down: codes still show, but the Pay Wallet isn't repaid.
    const settles = Effect.gen(function*() {
      const [r] = yield* sql<
        { n: number }
      >`SELECT count(*)::int AS n FROM checkouts WHERE step = 'settle' AND updated_at < now() - interval '10 minutes'`
        .pipe(Effect.orDie)
      if (r && r.n > 0) {
        yield* alerts.admin({
          kind: "warning",
          title: "Settlements are waiting",
          text: `${
            r.n === 1 ? "A checkout has" : `${r.n} checkouts have`
          } waited over 10 minutes to settle, so the Pay Wallet isn't repaid. Customers already have their codes.`,
          todo: "If the verifier is down, fix it, or remove it in Admin.",
          links: [{ label: "Admin", page: "/admin" }]
        })
      }
    })

    const check = Effect.all([
      section("purchases", purchases),
      section("settles", settles),
      section("cosigns", cosigns),
      section("solvency", solvency),
      section("draws", draws),
      // Bitrefill's word first, so a refund it says it made is matched on this same pass.
      section("refund word", invoiceWord),
      section("refund", refundWatch),
      // Reads only our database: said even while the RPC is down.
      section("refund reminder", refundReminders)
    ], { discard: true })
    yield* check.pipe(Effect.repeat(Schedule.spaced("10 minutes")), Effect.forkScoped)
    // Balances on their own, more often: a top-up or a drop is news within a minute, not ten.
    yield* section("balances", checkBalances).pipe(Effect.repeat(Schedule.spaced(BALANCES_EVERY)), Effect.forkScoped)
  })
)
