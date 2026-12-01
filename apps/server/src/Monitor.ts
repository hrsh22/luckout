import { REFUND_DUE_DAYS } from "@luckout/api"
import { Config, Effect, Layer, Option, Schedule, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { PublicKey } from "@solana/web3.js"
import { Alerts } from "./Alerts.ts"
import { Bitrefill, refundWord } from "./Bitrefill.ts"
import { type Ran, Solana } from "./Solana.ts"
import { OPEN_STEPS, usd } from "./Purchases.ts"
import { SealKey, unsealWith } from "./Seal.ts"
import { readSetting, writeSetting } from "./Settings.ts"

const SOL = 1_000_000_000n
/**
 * Below these the owner hears of it (the admin panel shows the same lines). Production keeps the full lines; staging
 * runs on a fraction, so it sets GAS_ALERT_PERCENT.
 */
const PERCENT = BigInt(process.env.GAS_ALERT_PERCENT || 100)
export const LOW_LINES = {
  /** The fee payer pays every fee and rent (Customer, Checkout and Randomness accounts, MagicBlock's fees): about a week of it. */
  feePayer: SOL * PERCENT / 100n,
  /** The Pay Wallet's float pays Bitrefill until `settle` repays it, and advances cover what it lacks: about a busy hour of cards. */
  float: 100_000_000n * PERCENT / 100n
} as const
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

/** How long before the Bitrefill client secret lapses the admin starts hearing about it. */
const SECRET_WARNING_MS = 14 * 24 * 60 * 60_000

/**
 * What to tell the admin about our Bitrefill client's secret, if anything. `expiresAt` is the
 * `client_secret_expires_at` Bitrefill returned when the client was registered: seconds since 1970,
 * or 0 for a secret that never expires. Once it lapses no guest login works, so no card can be bought.
 */
export const secretWarning = (expiresAt: number, now: number) => {
  if (expiresAt === 0) return undefined
  const left = expiresAt * 1000 - now
  if (left > SECRET_WARNING_MS) return undefined
  const day = new Date(expiresAt * 1000).toISOString().slice(0, 10)
  return left <= 0
    ? `the Bitrefill client secret expired on ${day}: guest checkout and Connect Bitrefill are down until a new client is registered (deploy/README.md)`
    : `the Bitrefill client secret expires on ${day}, in ${Math.ceil(left / 86_400_000)} day(s): register a new client before then (deploy/README.md), or cards stop being sold`
}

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
  const from = usdc.filter((t) => t.change < 0n).sort((a, b) => (a.change < b.change ? -1 : 1))[0]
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
    yield* Effect.suspend(() => bitrefill.invoice(invoiceId, String(unsealWith(key.value, `invoice:${c.id}`, sealed)))).pipe(
      Effect.flatMap(({ recipients: _, ...kept }) =>
        sql`UPDATE checkouts SET bitrefill = ${JSON.stringify(kept)}::jsonb,
              bitrefill_refunded_at = ${refundWord(kept) === "yes" ? sql`COALESCE(bitrefill_refunded_at, now())` : sql`bitrefill_refunded_at`}
            WHERE id = ${c.id}`
      ),
      Effect.catchCause((cause) => Effect.logWarning(`monitor: couldn't read Bitrefill's invoice ${invoiceId}`, cause))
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
  const from = last && last.since <= time(oldest.ordered_at) ? last : { signature: oldest.pay_sig, since: time(oldest.ordered_at) }
  const fresh = (yield* solana.signatures(config.pay_wallet, SCAN_LIMIT, from.signature)).reverse()
  let seen = from.signature
  for (const signature of fresh) {
    const ran = yield* solana.landed(signature)
    // Listed but not readable yet: the next pass starts here.
    if (!ran) break
    const r = receiptOf(ran, { payWallet: config.pay_wallet, vault: config.vault, mint: config.usdc_mint }, [config.owner, ...(solana.payWallet ? [solana.payWallet] : [])])
    if (r) {
      yield* sql`INSERT INTO pay_wallet_receipts (signature, amount, sender, landed_at)
                 VALUES (${signature}, ${Number(r.amount)}, ${r.sender ?? null}, ${new Date(r.time * 1000)}) ON CONFLICT DO NOTHING`.pipe(Effect.orDie)
    }
    seen = signature
  }
  yield* writeSetting("refund_watch", Scanned, { signature: seen, since: from.since }, "server")

  // Match: each transfer no checkout has taken yet, oldest first.
  const receipts = yield* sql<{ signature: string; amount: string; sender: string | null; landed_at: Date | string }>`
    SELECT signature, amount::text AS amount, sender, landed_at FROM pay_wallet_receipts r
    WHERE landed_at >= ${new Date(time(oldest.ordered_at))} AND NOT EXISTS (SELECT 1 FROM checkouts WHERE claimed_tx = r.signature)
    ORDER BY landed_at, signature`.pipe(Effect.orDie)
  const open = [...owed]
  for (const r of receipts) {
    const got = BigInt(r.amount)
    const fits = (short: boolean) =>
      open.filter((c) => {
        if (time(c.ordered_at) > time(r.landed_at) || c.not_refunds.includes(r.signature)) return false
        const owes = BigInt(c.owed)
        return short ? c.bitrefill_refunded_at !== null && got < owes && got * 100n >= owes * SHORT_REFUND_PERCENT : got === owes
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
    const what = `Bitrefill's refund for invoice ${c.invoice_id ?? "?"} (checkout ${c.id})`
    const amount = usd(got) + (short > 0n ? ` (${usd(short)} short of the ${usd(BigInt(c.owed))} owed: Bitrefill says it refunded, so the rest is taken as its fee)` : "")
    yield* alerts.admin(
      c.pay_to !== null && c.pay_to === r.sender
        ? `${what} reached the Pay Wallet: ${amount} from the address we paid, in ${r.signature}. Recorded; nothing to do.`
        : `${what} looks like it reached the Pay Wallet: ${amount} in ${r.signature}, but from ${r.sender ?? "an address we can't tell"}, not the address we paid. Recorded; check it, and clear the mark in the admin panel if it isn't the refund.`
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
    const invoice = `invoice ${c.invoice_id ?? "?"} (checkout ${c.id})`
    yield* alerts.admin(
      due.elsewhere
        ? `Bitrefill says it refunded ${invoice}, but nothing matching has reached the Pay Wallet in a day: ${usd(Number(c.owed))} owed, our payment ${c.pay_sig}. ` +
          `The refund went somewhere else: ask Bitrefill support where, naming the invoice (deploy/RUNBOOK.md). Said again in a week if it still hasn't come.`
        : `Bitrefill's refund for ${invoice} hasn't reached the Pay Wallet ${REFUND_DUE_DAYS} days after we paid: ${
          usd(Number(c.owed))
        }, our payment ${c.pay_sig}. Ask Bitrefill support for it (deploy/RUNBOOK.md). Said again in a week if it still hasn't come.`
    )
  }
})

/** Every 10 minutes, the things that quietly stop purchases if nobody notices. */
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
               count(*) FILTER (WHERE step IN ${sql.in(OPEN_STEPS)} AND created_at < now() - interval '15 minutes')::int AS late,
               count(*) FILTER (WHERE refund_pending > 0 AND refund_paid_at IS NULL AND updated_at < now() - interval '1 hour')::int AS owed
        FROM purchases`
      if (r && r.stuck > 0) yield* alerts.admin(`${r.stuck} purchase(s) stuck; see deploy/RUNBOOK.md`)
      if (r && r.late > 0) yield* alerts.admin(`${r.late} purchase(s) still unfinished after 15 minutes`)
      // A customer's money (ADR-0016): the Pay Wallet pays it as soon as it holds it, so an hour means it's short.
      if (r && r.owed > 0) yield* alerts.admin(`${r.owed} failed card(s) still wait over an hour for their refund from the Pay Wallet; top it up, or get Bitrefill's refund in (deploy/RUNBOOK.md)`)
    })

    /** Says `text` on the drop under the line, then once a day while it lasts (LOW_REPEAT_MS). */
    const low = (key: string, under: boolean, text: string) =>
      Effect.gen(function*() {
        const said = yield* readSetting("low_balances", LowSaid, {})
        const at = said[key]
        const now = Date.now()
        if (under && (at === undefined || now - at > LOW_REPEAT_MS)) {
          yield* alerts.admin(text)
          yield* writeSetting("low_balances", LowSaid, { ...said, [key]: now }, "server")
        } else if (!under && at !== undefined) {
          const { [key]: _, ...rest } = said
          yield* writeSetting("low_balances", LowSaid, rest, "server")
        }
      }).pipe(Effect.provideService(SqlClient.SqlClient, sql))

    const gas = Effect.gen(function*() {
      if (solana.feePayer) {
        yield* low(
          "feePayer",
          (yield* solana.balance(solana.feePayer)) < LOW_LINES.feePayer,
          `the fee payer ${solana.feePayer.toBase58()} has under ${solText(LOW_LINES.feePayer)} left; every purchase, deposit and Draw stops when it runs out`
        )
      }
      const config = yield* solana.config
      const float = yield* solana.account(config.pay_wallet)
      const usdc = float ? float.data.readBigUInt64LE(64) : 0n
      yield* low(
        "float",
        usdc < LOW_LINES.float,
        `the Pay Wallet's float is down to ${Number(usdc) / 1e6} USDC; checkouts advance what it lacks from their own money until the repay cap fills, then wait`
      )
      // `settle` repays the float, and advances top it up, only up to the owner's daily cap: past it, the float runs down
      // while Proceeds grow, and checkouts the float can't cover wait.
      const today = BigInt(Math.floor(Date.now() / 86_400_000))
      const repaid = config.repay_day === today ? config.repaid_today : 0n
      yield* low(
        "repayCap",
        config.repay_daily_cap > 0n && repaid * 5n >= config.repay_daily_cap * 4n,
        `today's repayments and advances to the Pay Wallet reached ${Number(repaid) / 1e6} of the ${Number(config.repay_daily_cap) / 1e6} USDC daily cap; raise it in the admin panel`
      )
    })

    const cosigns = Effect.gen(function*() {
      const today = yield* solana.cosignsToday
      const total = today.reduce((sum, [, n]) => sum + n, 0)
      const [busiest, most] = today.reduce<readonly [string, number]>((a, b) => (b[1] > a[1] ? b : a), ["", 0])
      yield* low(
        "cosigns",
        total >= COSIGN_ALERT,
        `the fee payer has paid for ${total} customer transactions today (UTC) across ${today.length} accounts, the most (${most}) for ${busiest}; that's unusual: check those accounts`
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
        sql<{ address: string }>`SELECT address FROM checkouts WHERE address IS NOT NULL AND step NOT IN ('done', 'rejected')`.pipe(Effect.orDie)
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
      const inFlight = checkouts.reduce((sum, co) =>
        sum + (co?.cards ?? []).reduce((s, card) =>
          s + (card.status.kind === "Pending" ? card.max_price : card.status.kind === "Drawing" ? card.max_price - card.reference_price : 0n), 0n), 0n)
      const owed = balances + config.free_reserve + config.locked_reserve + config.proceeds + inFlight - config.advanced
      if (held < owed) {
        yield* alerts.admin(
          `the Vault holds ${Number(held) / 1e6} USDC, less than the program owes: ${Number(owed) / 1e6} (Balances ${Number(balances) / 1e6}, ` +
            `reserve and Proceeds ${Number(config.free_reserve + config.locked_reserve + config.proceeds) / 1e6}, open Checkouts ${Number(inFlight) / 1e6} ` +
            `less ${Number(config.advanced) / 1e6} advanced). Pause the program and investigate now.`
        )
      }
    })

    // A Draw waits only for MagicBlock (about a second, or a new request after two minutes); one still unfinished after
    // ten minutes needs a look.
    const draws = Effect.gen(function*() {
      const [r] = yield* sql<{ n: number }>`SELECT count(*)::int AS n FROM checkouts WHERE step = 'draw' AND updated_at < now() - interval '10 minutes'`.pipe(Effect.orDie)
      if (r && r.n > 0) yield* alerts.admin(`${r.n} checkout(s) have a Draw still unfinished after 10 minutes`)
    })

    // A settlement waits only for the chain and, while the owner has named one, the verifier (ADR-0018). Ten minutes means
    // one of them is down: codes still show, but the Pay Wallet isn't repaid.
    const settles = Effect.gen(function*() {
      const [r] = yield* sql<{ n: number }>`SELECT count(*)::int AS n FROM checkouts WHERE step = 'settle' AND updated_at < now() - interval '10 minutes'`.pipe(Effect.orDie)
      if (r && r.n > 0) {
        yield* alerts.admin(`${r.n} checkout(s) have waited over 10 minutes to settle, so the Pay Wallet isn't repaid; if the verifier is down, fix it, or remove it in the Admin panel`)
      }
    })

    const check = Effect.all([
      section("purchases", purchases),
      section("settles", settles),
      section("gas", gas),
      section("cosigns", cosigns),
      section("solvency", solvency),
      section("draws", draws),
      // Bitrefill's word first, so a refund it says it made is matched on this same pass.
      section("refund word", invoiceWord),
      section("refund", refundWatch),
      // Reads only our database: said even while the RPC is down.
      section("refund reminder", refundReminders)
    ], { discard: true })

    // A registered Bitrefill client's secret lasts 90 days. Said once a day (and at each start) from two
    // weeks out: by the time a guest login fails, cards have already stopped.
    // Seconds since 1970, as Bitrefill gives it. Milliseconds, NaN or Infinity would never warn, so they stop the
    // server at start like any other value that isn't one.
    const secretExpiry = yield* Config.option(Config.schema(
      Schema.Finite.check(Schema.isLessThanOrEqualTo(1e11, { message: "seconds since 1970, not milliseconds" })),
      "BITREFILL_CLIENT_SECRET_EXPIRES_AT"
    ))
    const hasClient = Option.isSome(yield* Config.option(Config.String("BITREFILL_CLIENT_ID")))
    if (Option.isSome(secretExpiry)) {
      yield* Effect.suspend(() => {
        const warning = secretWarning(secretExpiry.value, Date.now())
        return warning ? alerts.admin(warning) : Effect.void
      }).pipe(Effect.repeat(Schedule.spaced("1 day")), Effect.forkScoped)
    } else if (hasClient) {
      // Forked, so a slow Telegram never delays the server's start.
      yield* alerts.admin("BITREFILL_CLIENT_SECRET_EXPIRES_AT isn't set, so nothing will warn before the Bitrefill client secret expires (deploy/README.md)").pipe(Effect.forkScoped)
    }
    yield* check.pipe(Effect.repeat(Schedule.spaced("10 minutes")), Effect.forkScoped)
  })
)
