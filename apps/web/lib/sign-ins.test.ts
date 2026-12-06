import assert from "node:assert/strict"
import { test } from "node:test"
import { signsInWithout } from "./sign-ins.ts"

// Privy won't unlink a customer's last way to sign in, so Settings offers Disconnect only when another one remains.

const telegram = { type: "telegram" }
const privyWallet = { type: "wallet", walletClientType: "privy" }
const mfaPasskey = { type: "passkey", enrolledInMfa: true }

test("someone who signed up with Telegram can't drop it: their Privy wallet and MFA passkey don't sign them in", () => {
  assert.equal(signsInWithout([telegram, privyWallet], "telegram"), false)
  assert.equal(signsInWithout([telegram, privyWallet, mfaPasskey], "telegram"), false)
  assert.equal(signsInWithout([telegram, privyWallet, { type: "smart_wallet" }], "telegram"), false)
})

test("an email, Google or an outside wallet is another way in", () => {
  assert.equal(signsInWithout([telegram, privyWallet, { type: "email" }], "telegram"), true)
  assert.equal(signsInWithout([telegram, privyWallet, { type: "google_oauth" }], "telegram"), true)
  assert.equal(
    signsInWithout([telegram, privyWallet, { type: "wallet", walletClientType: "phantom" }], "telegram"),
    true
  )
  assert.equal(signsInWithout([telegram, { type: "passkey", enrolledInMfa: false }], "telegram"), true)
})
