import { ConfigProvider, Effect, Exit, Layer } from "effect"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { DbMemory, DeploymentLock } from "./Db.ts"

// Two made-up program addresses.
const PRODUCTION = "11111111111111111111111111111112"
const STAGING = "11111111111111111111111111111113"

const start = (env: Record<string, string>) =>
  Layer.build(DeploymentLock).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))))

test("a database stays with the deployment that first used it: staging and production never share one", async () => {
  const exits = await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const production = { SOLANA_CLUSTER: "mainnet", SOLANA_PROGRAM_ID: PRODUCTION }
      return [
        yield* Effect.exit(start(production)),
        yield* Effect.exit(start(production)),
        yield* Effect.exit(start({ SOLANA_CLUSTER: "mainnet", SOLANA_PROGRAM_ID: STAGING })),
        yield* Effect.exit(start({ SOLANA_CLUSTER: "devnet", SOLANA_PROGRAM_ID: PRODUCTION }))
      ]
    })).pipe(Effect.provide(DbMemory))
  )
  assert.deepEqual(exits.map(Exit.isSuccess), [true, true, false, false])
})

test("another deployment's database, or NEAR's, is refused before any migration touches it", async () => {
  const { PGlite } = await import("@electric-sql/pglite")
  const { PgliteClient } = await import("@effect/sql-pglite")
  const { Migrator, SqlClient } = await import("effect/sql")
  const { migrationSteps } = await import("./Db.ts")
  /**
   * A database migrated up to (not including) `upTo`, or NEAR's (its `settings` and its `relays`, which 0041 would drop),
   * with `settings` rows; then a mainnet server for PRODUCTION starts on it.
   */
  const startOn = async (upTo: string | "near", settings: Record<string, string>) => {
    const pg = await PGlite.create()
    const result = await Effect.runPromise(
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        if (upTo === "near") {
          yield* sql`CREATE TABLE settings (key TEXT PRIMARY KEY, value JSONB NOT NULL, updated_by TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`
          yield* sql`CREATE TABLE relays (delegate_hash TEXT PRIMARY KEY)`
        } else {
          yield* Migrator.make({})({
            loader: Migrator.fromRecord(
              Object.fromEntries(Object.entries(migrationSteps).filter(([name]) => name < upTo))
            )
          })
        }
        for (const [key, value] of Object.entries(settings)) {
          yield* sql`INSERT INTO settings (key, value, updated_by) VALUES (${key}, ${
            JSON.stringify(value)
          }::jsonb, 'server')`
        }
        const exit = yield* Effect.exit(
          Effect.scoped(start({ SOLANA_CLUSTER: "mainnet", SOLANA_PROGRAM_ID: PRODUCTION }))
        )
        const [migrations] = yield* sql<{ t: string | null }>`SELECT to_regclass('effect_sql_migrations')::text AS t`
        const [last] = migrations?.t
          ? yield* sql<{ id: number }>`SELECT max(migration_id)::int AS id FROM effect_sql_migrations`
          : [{ id: 0 }]
        const [relays] = yield* sql<{ t: string | null }>`SELECT to_regclass('relays')::text AS t`
        return { started: Exit.isSuccess(exit), last: last?.id, relays: relays?.t ?? null }
      }).pipe(Effect.provide(PgliteClient.layer({ liveClient: pg })))
    )
    await pg.close()
    return result
  }
  // The NEAR build recorded its network and contract in settings.
  assert.deepEqual(await startOn("near", { network: "mainnet", contract: "app.luckout.near" }), {
    started: false,
    last: 0,
    relays: "relays"
  })
  assert.deepEqual(
    await startOn("near", { network: "testnet" }),
    { started: false, last: 0, relays: "relays" },
    "one from before it recorded its contract"
  )
  // Staging's database, one migration behind: refused as it stands.
  assert.deepEqual(await startOn("0041", { cluster: "mainnet", program: STAGING }), {
    started: false,
    last: 1,
    relays: null
  })
  // This deployment's own, one migration behind: migrated.
  assert.deepEqual(await startOn("0041", { cluster: "mainnet", program: PRODUCTION }), {
    started: true,
    last: 43,
    relays: null
  })
})

// A database that ran a migration never runs it again, so editing one changes only fresh databases: a change goes in a
// new migration. Each one, once merged, is pinned here by its source. Squashing them is the one time these change.
const WRITTEN = {
  "0001_schema": "a404f9dbf594f1ab",
  "0041_drop_near_leftovers": "736dc392ea836bdd",
  "0042_purchases_seen": "ce999214ca4db1c5",
  "0043_chat_record": "5c0f0a5c70e8c564"
}

test("a merged migration never changes: what it should have done goes in a new one", () => {
  const src = readFileSync(new URL("./Db.ts", import.meta.url), "utf8")
  const steps = Object.fromEntries(
    [...src.matchAll(/^  "(\d{4}_\w+)": ([\s\S]*?)(?=^  "\d{4}_|^\}\nconst migrations)/gm)]
      .map((
        [, name, body]
      ) => [name, createHash("sha256").update(body!.trimEnd().replace(/,$/, "")).digest("hex").slice(0, 16)])
  )
  for (const [name, hash] of Object.entries(WRITTEN)) {
    assert.equal(steps[name], hash, `${name} changed; put the change in a new migration`)
  }
})
