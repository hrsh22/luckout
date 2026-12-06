import { PgClient } from "@effect/sql-pg"
import { PgliteClient } from "@effect/sql-pglite"
import { PGlite } from "@electric-sql/pglite"
import { Config, Effect, Layer, Option } from "effect"
import { Migrator, SqlClient, type SqlError } from "effect/sql"
import { mkdirSync } from "node:fs"
import { Cluster, ProgramId } from "./Solana.ts"

// Exactly one server process per database (ADR-0006): a second one would poll Telegram twice
// and race the operator's transaction nonces. The lock lives as long as this connection.
const SingleInstance = Layer.effectDiscard(
  Effect.gen(function*() {
    const conn = yield* (yield* SqlClient.SqlClient).reserve
    const rows = yield* conn.execute("SELECT pg_try_advisory_lock(735001) AS ok", [], undefined)
    if (rows[0]?.ok !== true) {
      return yield* Effect.die("Another Luckout server is already running against this database")
    }
  }).pipe(Effect.orDie)
)

type Sql = Layer.Layer<SqlClient.SqlClient, SqlError.SqlError>

/** Postgres when DATABASE_URL is set, otherwise PGlite in `.data/` (no install, ADR-0006). */
const Client = Layer.unwrap(
  Effect.gen(function*() {
    const url = yield* Config.option(Config.Redacted("DATABASE_URL"))
    if (Option.isSome(url)) {
      const pg: Sql = SingleInstance.pipe(Layer.provideMerge(PgClient.layer({ url: url.value })))
      return pg
    }
    const dataDir = new URL("../.data/pglite", import.meta.url).pathname
    mkdirSync(dataDir, { recursive: true })
    const lite: Sql = PgliteClient.layer({ dataDir })
    return lite
  })
)

/**
 * Every migration by name, in order. The Migrator runs only the ones numbered above the last it ran, so a new one is
 * 0042 or later, and `0001_schema` runs only on a new database. Migrations 0001–0040 built the schema up from the NEAR
 * build and are squashed into `0001_schema`; 0041 drops what the NEAR build left in databases made by them (staging's).
 */
export const migrationSteps = {
  "0001_schema": Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    // Switches changed from the admin panel, and the deployment this database belongs to (DeploymentLock).
    yield* sql`CREATE TABLE settings (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL,
      updated_by TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`
    // Every account that ever signed in: the solvency check sums their balances (Monitor.ts). Who they are in Privy, for
    // the admin's Users page (Auth.ts); `logins` and `created_with` hold emails, so they're sealed like the Checkout Email.
    // When their Deposit Address lost its approval (another app's replaced ours), so they're told once; and until when
    // they've seen their Activity.
    yield* sql`CREATE TABLE known_accounts (
      account_id TEXT PRIMARY KEY,
      first_seen TIMESTAMPTZ NOT NULL DEFAULT now(),
      approval_lost_at TIMESTAMPTZ,
      privy_id TEXT,
      logins TEXT,
      created_with TEXT,
      last_sign_in TIMESTAMPTZ,
      activity_seen_at TIMESTAMPTZ)`
    // "Sign out everywhere" ends every session issued before `after`; a session signed out before its token expired is
    // kept by its signature until that expiry (Auth.ts).
    yield* sql`CREATE TABLE session_resets (account_id TEXT PRIMARY KEY, after TIMESTAMPTZ NOT NULL)`
    yield* sql`CREATE TABLE ended_sessions (tag TEXT PRIMARY KEY, expires_at TIMESTAMPTZ NOT NULL)`
    yield* sql`CREATE TABLE telegram_links (
      telegram_user_id BIGINT PRIMARY KEY,
      account_id TEXT NOT NULL,
      chat_id BIGINT NOT NULL,
      linked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      telegram_name TEXT NOT NULL DEFAULT '')`
    yield* sql`CREATE UNIQUE INDEX telegram_links_account ON telegram_links (account_id)`
    // Guest checkout (ADR-0012): each customer's Checkout Email, sealed, with a keyed hash so Bitrefill's per-email
    // limits can be counted without reading it.
    yield* sql`CREATE TABLE checkout_emails (
      account_id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      email_key TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`
    // Connect Bitrefill (ADR-0012): a customer's own Bitrefill login, its tokens sealed together, refreshed with the
    // guest client it was made under until that client lapses (GuestClient.ts).
    yield* sql`CREATE TABLE bitrefill_connections (
      account_id TEXT PRIMARY KEY,
      tokens TEXT NOT NULL,
      access_expires_at TIMESTAMPTZ NOT NULL,
      refreshed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      client_id TEXT)`
    // A Checkout (ADR-0013, ADR-0015): the cards a customer confirmed together, one numbered Checkout account in the
    // program, with one admission, one invoice, one payment from the Pay Wallet and one settlement each round. What its
    // payment advanced from the Vault (ADR-0016); Bitrefill's refund for cards it didn't deliver, as the server or an
    // admin found it, the transfers an admin said aren't it, and when the admins were last reminded it's late; what
    // Bitrefill says about its invoice (Bitrefill.ts: InvoiceFacts, without emails) and which one-time alerts about it
    // were said. A guest checkout keeps the Checkout Email it was placed under (sealed, bound to the checkout).
    // `retell`: a notice Telegram didn't take, sent again by the reconciler.
    yield* sql`CREATE TABLE checkouts (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      account_id TEXT NOT NULL,
      step TEXT NOT NULL,
      error TEXT,
      admit_tx JSONB,
      settle_tx JSONB,
      buyer TEXT CHECK (buyer IN ('guest', 'account')),
      email_key TEXT,
      invoice_id TEXT,
      invoice_token TEXT,
      invoice_at TIMESTAMPTZ,
      pay_to TEXT,
      pay_amount BIGINT,
      pay_tx JSONB,
      ordered_at TIMESTAMPTZ,
      attempts INT NOT NULL DEFAULT 0,
      next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      email TEXT,
      retell BOOLEAN NOT NULL DEFAULT false,
      number BIGINT,
      address TEXT,
      advance BIGINT,
      claimed_tx TEXT,
      claimed_at TIMESTAMPTZ,
      claimed_by TEXT,
      claimed_from TEXT,
      not_refunds TEXT[] NOT NULL DEFAULT '{}',
      refund_reminded_at TIMESTAMPTZ,
      bitrefill JSONB,
      bitrefill_said TEXT[] NOT NULL DEFAULT '{}',
      bitrefill_refunded_at TIMESTAMPTZ,
      refund_short BIGINT)`
    // The reconciler's (Purchases.ts: CHECKOUT_OPEN_STEPS), the account's, the payments', and the notices to send again.
    yield* sql`CREATE INDEX checkouts_open ON checkouts (next_attempt_at) WHERE step IN ('admit', 'ordering', 'pay', 'delivery', 'settle', 'draw')`
    yield* sql`CREATE INDEX checkouts_account ON checkouts (account_id, step)`
    yield* sql`CREATE INDEX checkouts_ordered ON checkouts (ordered_at) WHERE ordered_at IS NOT NULL`
    yield* sql`CREATE INDEX checkouts_retell ON checkouts (updated_at) WHERE retell`
    // A card: one purchase, at its place in its Checkout. A Lucky card waits on its round's randomness between settle and
    // its Draw. A delivered card keeps the invoice order it came from (`order_id`), its voucher's currency, and its
    // use-by date outside its sealed Redemption Data. `used_at`: when the customer marked it used, their own note. A
    // failed card keeps the part of its refund that had to wait for the Pay Wallet, and when and how that was paid.
    yield* sql`CREATE TABLE purchases (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      account_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      voucher_id TEXT NOT NULL,
      voucher_name TEXT NOT NULL,
      package_value TEXT NOT NULL,
      requested_mode JSONB,
      reference_price BIGINT NOT NULL,
      step TEXT NOT NULL,
      error TEXT,
      admit_tx JSONB,
      contract_purchase_id BIGINT,
      admitted JSONB,
      invoice_id TEXT,
      redemption TEXT,
      settle_tx JSONB,
      draw JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      max_debit BIGINT,
      attempts INT NOT NULL DEFAULT 0,
      next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      ordered_at TIMESTAMPTZ,
      quoted_lucky_amount BIGINT,
      email_key TEXT,
      buyer TEXT CHECK (buyer IN ('guest', 'account')),
      use_by TIMESTAMPTZ,
      checkout_id UUID NOT NULL REFERENCES checkouts (id),
      position INT NOT NULL DEFAULT 0,
      order_id TEXT,
      currency TEXT,
      used_at TIMESTAMPTZ,
      round SMALLINT,
      refund_pending BIGINT,
      refund_paid_at TIMESTAMPTZ,
      refund_tx TEXT,
      UNIQUE (account_id, idempotency_key))`
    yield* sql`CREATE INDEX purchases_account ON purchases (account_id, created_at DESC)`
    yield* sql`CREATE INDEX purchases_checkout ON purchases (checkout_id, position)`
    yield* sql`CREATE INDEX purchases_open ON purchases (next_attempt_at) WHERE step IN ('admit', 'ordering', 'pay', 'delivery', 'confirm', 'fail', 'drawing')`
    yield* sql`CREATE INDEX purchases_waiting ON purchases (created_at) WHERE step IN ('waiting', 'restock')`
    yield* sql`CREATE INDEX purchases_ordered ON purchases (ordered_at) WHERE ordered_at IS NOT NULL`
    yield* sql`CREATE INDEX purchases_email_key ON purchases (email_key, created_at) WHERE email_key IS NOT NULL`
    yield* sql`CREATE INDEX purchases_use_by ON purchases (voucher_id, created_at) WHERE use_by IS NOT NULL`
    yield* sql`CREATE INDEX purchases_refund_pending ON purchases (updated_at) WHERE refund_pending > 0 AND refund_paid_at IS NULL`
    // A Buy tapped in the bot while the Balance was short waits here for the money, until its quote expires (ADR-0015).
    yield* sql`CREATE TABLE pending_buys (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      chat_id BIGINT NOT NULL,
      cards JSONB NOT NULL,
      balance BIGINT NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now())`
    // Top-Ups from other chains (TopUp.ts): every 1Click swap of a customer's money, so it's never out of sight: what was
    // sent, where, its latest status, any delivery or refund (to `refund_to`, on the source chain), what reached 1Click
    // so far (`deposited`), the transaction when the app paid it from the customer's wallet, and which Telegram notices
    // went out (`retell`: one Telegram didn't take). `dismissed_at`: the customer dismissed it before paying into it.
    yield* sql`CREATE TABLE intents_swaps (
      deposit_address TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      usdc BIGINT NOT NULL,
      checked_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      symbol TEXT,
      chain TEXT,
      amount_in TEXT,
      deposit_memo TEXT,
      deadline TIMESTAMPTZ,
      time_estimate INT,
      status TEXT,
      status_at TIMESTAMPTZ,
      deposit_seen_at TIMESTAMPTZ,
      delivered_tx TEXT,
      refunded TEXT,
      refund_reason TEXT,
      told TEXT[] NOT NULL DEFAULT '{}',
      deposited TEXT,
      deposit_tx TEXT,
      retell BOOLEAN NOT NULL DEFAULT false,
      amount_in_raw TEXT,
      dismissed_at TIMESTAMPTZ,
      refund_to TEXT)`
    yield* sql`CREATE INDEX intents_swaps_account ON intents_swaps (account_id, created_at)`
    // USDC that reached the Pay Wallet from outside (not from the Vault, not signed by the Pay Wallet), each with who sent
    // it, so a Bitrefill refund that lands before its card is known to have failed is still matched (Monitor.ts).
    yield* sql`CREATE TABLE pay_wallet_receipts (signature TEXT PRIMARY KEY, amount BIGINT NOT NULL, sender TEXT, landed_at TIMESTAMPTZ NOT NULL)`
    // The Balance's Activity (Wallet): each deposit the sweep moved in and each withdrawal we co-signed, as it landed;
    // cards, refunds and cashback are on their purchases already.
    yield* sql`CREATE TABLE balance_moves (
      signature TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('deposit', 'withdrawal')),
      amount BIGINT NOT NULL,
      fee BIGINT NOT NULL DEFAULT 0,
      to_address TEXT,
      at TIMESTAMPTZ NOT NULL DEFAULT now())`
    yield* sql`CREATE INDEX balance_moves_account ON balance_moves (account_id, at)`
  }),
  // What the NEAR build left in databases that 0001–0040 made: its sign-in nonces, relayer, Bitrefill credit refills,
  // NEAR Intents move-ins and send-backs, swap-paid Top-Ups, and its record of accounts the contract knew. On a new
  // database there's nothing to drop.
  "0041_drop_near_leftovers": Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* sql`DROP TABLE IF EXISTS auth_nonces, relays, refills`
    yield* sql`ALTER TABLE intents_swaps DROP COLUMN IF EXISTS direction, DROP COLUMN IF EXISTS move_in, DROP COLUMN IF EXISTS move,
               DROP COLUMN IF EXISTS move_detail, DROP COLUMN IF EXISTS amount_out, DROP COLUMN IF EXISTS origin_asset,
               DROP COLUMN IF EXISTS origin_amount, DROP COLUMN IF EXISTS wallet, DROP COLUMN IF EXISTS paid_symbol,
               DROP COLUMN IF EXISTS paid_mint, DROP COLUMN IF EXISTS paid_amount, DROP COLUMN IF EXISTS paid_raw`
    yield* sql`ALTER TABLE known_accounts DROP COLUMN IF EXISTS onchain, DROP COLUMN IF EXISTS checked_at`
  }),
  // Purchases has its own "new" dot (a card that couldn't be delivered), seen apart from the Wallet's money. It starts
  // where the Wallet's is, so nobody gets a dot for what they've already seen there.
  "0042_purchases_seen": Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE known_accounts ADD COLUMN purchases_seen_at TIMESTAMPTZ`
    yield* sql`UPDATE known_accounts SET purchases_seen_at = activity_seen_at`
  }),
  "0043_chat_record": Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    // The chat record (ADR-0019, ChatRecord.ts). Every update from a private chat with the bot, and every call that
    // shows something in one (a message, an edit, a tap's answer), with what came of it: `outcome` is null until
    // Telegram answers, so a send that never got an answer still shows. `body` is sealed: the update, or the call's
    // payload. `about` names what a notice was about (a checkout, a swap). Kept for a year, after an unlink too.
    yield* sql`CREATE TABLE telegram_messages (
      id BIGSERIAL PRIMARY KEY,
      at TIMESTAMPTZ NOT NULL DEFAULT now(),
      chat_id BIGINT,
      account_id TEXT,
      incoming BOOLEAN NOT NULL,
      kind TEXT NOT NULL,
      message_id BIGINT,
      body TEXT NOT NULL,
      outcome TEXT,
      error TEXT,
      about TEXT)`
    yield* sql`CREATE INDEX telegram_messages_chat ON telegram_messages (chat_id, id)`
    yield* sql`CREATE INDEX telegram_messages_at ON telegram_messages (at)`
    // Each hourly check of the Agent's TEE. `report` is NEAR AI's evidence as it came, kept when it holds a signing key
    // no earlier passing check's report did: what proves a key that signed a reply was the TEE's.
    yield* sql`CREATE TABLE agent_attestations (
      nonce TEXT PRIMARY KEY,
      checked_at TIMESTAMPTZ NOT NULL,
      model TEXT NOT NULL,
      ok BOOLEAN NOT NULL,
      keys JSONB NOT NULL,
      checks JSONB NOT NULL,
      report TEXT)`
    yield* sql`CREATE INDEX agent_attestations_checked ON agent_attestations (checked_at)`
    // Every completion of the Agent's model: the exact bytes the TEE signed the hashes of (compressed, then sealed),
    // NEAR AI's signature, the key it recovers to, and the check it was verified against.
    yield* sql`CREATE TABLE agent_completions (
      id TEXT PRIMARY KEY,
      at TIMESTAMPTZ NOT NULL DEFAULT now(),
      account_id TEXT NOT NULL,
      chat_id BIGINT,
      request BYTEA NOT NULL,
      response BYTEA NOT NULL,
      verified BOOLEAN NOT NULL,
      signature JSONB,
      signer TEXT,
      attestation TEXT)`
    yield* sql`CREATE INDEX agent_completions_chat ON agent_completions (chat_id, at)`
    yield* sql`CREATE INDEX agent_completions_at ON agent_completions (at)`
  })
}
const migrations = Migrator.fromRecord(migrationSteps)

/**
 * A database belongs to one deployment for good: the first server to start records its cluster and program, and a
 * server for another refuses to start against it. So devnet and mainnet data never mix, and neither do staging and
 * production, which are both on mainnet with programs of their own (ADR-0015). The check comes before any migration,
 * so a database it refuses is left as it was; the record comes after, once the `settings` table exists.
 */
export const DeploymentLock = Layer.effectDiscard(
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const ours = { cluster: yield* Cluster, program: (yield* ProgramId).toBase58() }
    const setting = { cluster: "SOLANA_CLUSTER", program: "SOLANA_PROGRAM_ID" }
    // A fresh database has no settings table yet. The NEAR build recorded its network (and later its contract) there,
    // and its database ends at migration 0029: 0041 would drop its tables.
    const [table] = yield* sql<{ t: string | null }>`SELECT to_regclass('settings')::text AS t`
    const recorded = table?.t
      ? new Map(
        (yield* sql<
          { key: string; value: unknown }
        >`SELECT key, value FROM settings WHERE key IN ('network', 'contract', 'cluster', 'program')`)
          .map((r) => [r.key, r.value])
      )
      : new Map<string, unknown>()
    const near = recorded.get("contract") ?? recorded.get("network")
    if (near !== undefined) {
      return yield* Effect.die(
        `This database belongs to the NEAR deployment (${String(near)}). The Solana deployment needs a fresh database.`
      )
    }
    for (const key of ["cluster", "program"] as const) {
      const value = recorded.get(key)
      if (value !== undefined && value !== ours[key]) {
        return yield* Effect.die(
          `This database belongs to ${String(value)}, but ${setting[key]} is ${
            ours[key]
          }. Point DATABASE_URL at that deployment's own database.`
        )
      }
    }
    yield* Migrator.make({})({ loader: migrations })
    for (const key of ["cluster", "program"] as const) {
      yield* sql`INSERT INTO settings (key, value, updated_by) VALUES (${key}, ${
        JSON.stringify(ours[key])
      }::jsonb, 'server') ON CONFLICT (key) DO NOTHING`
    }
  }).pipe(Effect.orDie)
)

export const DbLive = DeploymentLock.pipe(Layer.provideMerge(Client))

// Tests migrate one database per process and start each fresh one from its dump: ~70ms instead of
// ~1s to boot and migrate. (The template is closed once dumped; left open, the process lingers 10s.)
let migrated: Promise<File | Blob> | undefined
const migratedDump = () =>
  migrated ??= PGlite.create().then(async (pg) => {
    await Effect.runPromise(
      Effect.provide(Migrator.make({})({ loader: migrations }), PgliteClient.layer({ liveClient: pg }))
    )
    const dump = await pg.dumpDataDir("none")
    await pg.close()
    return dump
  })

/** A fresh in-memory database, for tests. */
export const DbMemory = PgliteClient.layerFrom(
  Effect.acquireRelease(
    Effect.promise(async () => PGlite.create({ loadDataDir: await migratedDump() })),
    (pg) => Effect.promise(() => pg.close())
  ).pipe(Effect.flatMap((liveClient) => PgliteClient.make({ liveClient })))
)
