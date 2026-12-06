import assert from "node:assert/strict"
import { test } from "node:test"
import { canAdd, currentWay, signsInWithout, wayName, wayNote, waysIn } from "./sign-ins.ts"

const telegram = { type: "telegram", telegramUserId: "42", username: "hrsh", latestVerifiedAt: "2026-12-01T00:00:00Z" }
const google = { type: "google_oauth", email: "a@gmail.com", subject: "g1", latestVerifiedAt: "2026-12-03T00:00:00Z" }
const phantom = {
  type: "wallet",
  chainType: "solana",
  walletClientType: "phantom",
  address: "7xKqPhantom1111111111111111111111111111113f",
  latestVerifiedAt: "2026-12-02T00:00:00Z"
}
const privyWallet = { type: "wallet", chainType: "solana", walletClientType: "privy", address: "3aKpPrivy" }
const mfaPasskey = { type: "passkey", enrolledInMfa: true }

test("ways in are what our sign-in window offers: not the Privy wallet, a passkey or an Ethereum wallet", () => {
  assert.deepEqual(waysIn([telegram, privyWallet, mfaPasskey, { type: "smart_wallet" }]), [telegram])
  assert.deepEqual(waysIn([{ type: "wallet", chainType: "ethereum", walletClientType: "metamask" }]), [])
  assert.deepEqual(waysIn([{ type: "phone" }, { type: "passkey", enrolledInMfa: false }]), [])
})

// Privy won't unlink a customer's last way to sign in, so Settings offers Disconnect only when another one remains.
test("someone who signed up with Telegram can't drop it: their Privy wallet and MFA passkey don't sign them in", () => {
  assert.equal(signsInWithout([telegram, privyWallet], "telegram"), false)
  assert.equal(signsInWithout([telegram, privyWallet, mfaPasskey], "telegram"), false)
  assert.equal(signsInWithout([telegram, privyWallet, { type: "passkey", enrolledInMfa: false }], "telegram"), false)
})

test("an email, Google or an outside wallet is another way in", () => {
  assert.equal(signsInWithout([telegram, privyWallet, { type: "email" }], "telegram"), true)
  assert.equal(signsInWithout([telegram, privyWallet, google], "telegram"), true)
  assert.equal(signsInWithout([telegram, privyWallet, phantom], "telegram"), true)
})

test("this session's way: the one noted at sign-in, else the one used last", () => {
  const all = [telegram, privyWallet, google, phantom]
  // Google was linked after a Telegram sign-in: linking marks it newest, but the note still says Telegram.
  assert.equal(currentWay(all, "telegram"), telegram)
  assert.equal(currentWay(all, wayNote(phantom)), phantom)
  assert.equal(currentWay(all, undefined), google)
  // A note for a way since removed falls back too.
  assert.equal(currentWay([telegram, phantom], "google_oauth"), phantom)
  assert.equal(currentWay([privyWallet], undefined), undefined)
})

test("the note keeps no email or name, only the kind (and a wallet's public address)", () => {
  assert.equal(wayNote(google), "google_oauth")
  assert.equal(wayNote({ type: "email", address: "a@b.c" }), "email")
  assert.equal(wayNote(phantom), `wallet:${phantom.address}`)
})

test("each way is named by its kind and whose it is", () => {
  assert.deepEqual(wayName(google), { kind: "Google", who: "a@gmail.com" })
  assert.deepEqual(wayName({ type: "email", address: "a@b.c" }), { kind: "Email", who: "a@b.c" })
  assert.deepEqual(wayName(telegram), { kind: "Telegram", who: "@hrsh" })
  assert.deepEqual(wayName({ type: "telegram", username: null, firstName: "Ada", lastName: null }), {
    kind: "Telegram",
    who: "Ada"
  })
  assert.deepEqual(wayName(phantom), { kind: "Phantom", who: phantom.address })
  assert.equal(wayName({ type: "wallet", walletClientType: "jupiter" }).kind, "Jupiter")
  assert.equal(wayName({ type: "wallet", walletClientType: "unknown" }).kind, "Wallet")
  assert.equal(wayName({ type: "wallet", walletClientType: "Luckout Test Wallet" }).kind, "Luckout Test")
  assert.equal(wayName({ type: "wallet", walletClientType: "jupiter_wallet" }).kind, "Jupiter")
  assert.equal(wayName({ type: "wallet" }).kind, "Wallet")
})

test("one of each can be added, and another wallet any time", () => {
  assert.deepEqual(canAdd([telegram, privyWallet]), ["email", "google_oauth", "wallet"])
  assert.deepEqual(canAdd([telegram, google, { type: "email" }, phantom]), ["wallet"])
})
