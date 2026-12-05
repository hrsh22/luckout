// What must stay true across the repository's parts: TypeScript's copies of the program's constants, docs that name
// files and processes that exist, and no secret in git.
import { DEFAULT_LIMITS, MAX_CART, MIN_DEPOSIT } from "@luckout/api"
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { test } from "node:test"
import assert from "node:assert/strict"
import { MIN_PRICE } from "./Bitrefill.ts"

const root = new URL("../../../", import.meta.url)
const read = (f: string) => readFileSync(new URL(f, root), "utf8")
const tracked = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" }).split("\n").filter(Boolean)

test("the server and the API use the program's own limits", () => {
  const rust = read("programs/luckout/src/lib.rs") + read("programs/luckout/src/state.rs") +
    read("programs/luckout/src/game.rs")
  const constant = (name: string) =>
    Number(rust.match(new RegExp(`const ${name}: \\w+ = ([\\d_]+);`))![1]!.replaceAll("_", ""))
  assert.equal(MAX_CART, constant("MAX_CART"))
  assert.equal(Number(MIN_DEPOSIT), constant("MIN_DEPOSIT"))
  assert.equal(DEFAULT_LIMITS.perPurchase, constant("DEFAULT_PER_PURCHASE_LIMIT"))
  assert.equal(DEFAULT_LIMITS.daily, constant("DEFAULT_DAILY_LIMIT"))
  assert.equal(MIN_PRICE, constant("MIN_REFERENCE_PRICE"))
})

const docs = tracked.filter((f) => f.endsWith(".md") && !f.startsWith(".agents/") && !f.startsWith(".claude/"))

test("a file the docs name in code font exists", () => {
  const missing = docs.flatMap((d) =>
    [...read(d).matchAll(/`((?:apps|packages|programs|deploy|\.github)\/[\w./[\]()-]+\.\w+)(?::[\d,-]+)?`/g)]
      .map((m) => m[1]!)
      .filter((f) => !existsSync(new URL(f, root)))
      .map((f) => `${d}: ${f}`)
  )
  assert.deepEqual(missing, [])
})

test("the docs name the pm2 process and the program ids the code uses", () => {
  const name = read("deploy/ecosystem.config.cjs").match(/name: "([\w-]+)"/)![1]
  for (const d of docs) {
    for (const [, used] of read(d).matchAll(/`pm2 (?:start|stop|restart|reload|logs|delete) ([\w-]+)(?![\w/.-])/g)) {
      assert.equal(used, name, d)
    }
  }
  const ids = [...read("programs/luckout/src/lib.rs").matchAll(/declare_id!\("(\w+)"\)/g)].map((m) => m[1]!)
  assert.equal(ids.length, 3)
  // The devnet id is the default build's; staging and production each have a row.
  for (const id of ids.slice(1)) assert.ok(read("deploy/README.md").includes(id), id)
})

test("git holds no private key or token", () => {
  const secrets = [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    // A Solana keypair file: 64 bytes as a JSON array.
    /\[\s*(?:\d{1,3}\s*,\s*){63}\d{1,3}\s*\]/,
    // Telegram bot, GitHub, AWS and sk- (OpenAI-style) tokens.
    /\b\d{8,10}:AA[\w-]{33}\b/,
    /\bgh[pousr]_[A-Za-z0-9]{36}\b/,
    /\bAKIA[0-9A-Z]{16}\b/,
    /\bsk-[A-Za-z0-9_-]{32,}\b/
  ]
  const found = tracked
    .filter((f) =>
      existsSync(new URL(f, root)) && !/\.(png|jpe?g|gif|ico|webp|woff2?|ttf|so|lock)$|pnpm-lock\.yaml$/.test(f)
    )
    .flatMap((f) => secrets.filter((re) => re.test(read(f))).map((re) => `${f}: ${re.source.slice(0, 30)}`))
  assert.deepEqual(found, [])
  assert.deepEqual(
    tracked.filter((f) => /(^|\/)\.env(\.|$)/.test(f) && !f.endsWith(".env.example")),
    [],
    "a .env is tracked"
  )
})
