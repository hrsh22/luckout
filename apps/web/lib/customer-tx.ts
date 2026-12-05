// Checks a customer transaction before their wallet signs it. Their Privy wallet signs with no prompt whatever our
// server prepared (transactions.ts), so a server that was broken into could otherwise answer any tap with a withdrawal
// of the whole Balance, or a new delegate over the Deposit Address that takes what arrives later. Each one must do
// exactly what the customer tapped, to the program this site was built for, with nothing else but compute settings and
// the opening of token accounts at our fee payer's cost. It's checked against what the site was built with (PROGRAM_ID,
// the cluster's USDC and the addresses they make), never against GET /program, which the server serves. No `@/`
// imports, so `node --test` can load it.

import type { Mode } from "@luckout/api"
import { ASSOCIATED_TOKEN_PROGRAM_ADDRESS, findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token"
import { address, getProgramDerivedAddress } from "@solana/kit"
import { anchorData, COMPUTE_BUDGET, decodeMessage, PROGRAM_ID, same, u32, u64 } from "./owner-tx.ts"

/** Jupiter's swap program (apps/server/src/Swap.ts). */
const JUPITER = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4"

/**
 * The most a withdrawal may pay for opening its address's USDC account, in micro-USDC. That charge goes to the Pay
 * Wallet's USDC account, which can't be checked here (no RPC reaches the browser, and GET /program is the server's
 * word), so it must be exactly the charge the customer was shown, and at most this: all a server that was broken into
 * could take from one withdrawal. An honest charge is that account's rent, about 0.002 SOL ($0.30 at $150 a SOL).
 */
// ponytail: fixed, so with SOL above about $490 an honest charge passes it and such withdrawals are refused; raise it then.
export const MAX_ACCOUNT_CHARGE = 1_000_000

/** What the customer tapped (useWalletActions). */
export type CustomerAction =
  | { readonly _tag: "approve"; readonly mode: Mode }
  | { readonly _tag: "set_default_mode"; readonly mode: Mode }
  /** Micro-USDC strings: "No limit" is u64's maximum. */
  | { readonly _tag: "set_limits"; readonly perPurchase: string; readonly daily: string }
  /** `fee`: the charge the customer was shown for opening `to`'s USDC account, taken from `amount`. */
  | { readonly _tag: "withdraw"; readonly amount: number; readonly to: string; readonly fee: number }
  /** Whichever card: the program reclaims only the customer's own, after 24 hours, into their own Balance. */
  | { readonly _tag: "reclaim" }
  /** `mint`: the token at the Deposit Address that's swapped into the Balance. */
  | { readonly _tag: "swap"; readonly mint: string }

const mode = (m: Mode) => m === "normal" ? [0] : [1, ...u32(m.lucky)]

/** One Luckout instruction it must have: its data, and the accounts it must name, at their place, with why if not. */
interface Wanted {
  readonly data: Uint8Array
  readonly accounts: ReadonlyArray<readonly [at: number, address: string | undefined, why: string]>
}

/**
 * Why `transaction` (base64, as the server prepared it) isn't safe for `signer`, the customer's wallet, to sign for
 * `action`, or undefined if it is. `mint` is the cluster's USDC (USDC_MINT).
 */
export async function customerTxProblem(
  transaction: string,
  action: CustomerAction,
  signer: string,
  mint: string
): Promise<string | undefined> {
  const message = decodeMessage(transaction)
  // The server builds legacy transactions, and v0 for a swap.
  if (message.version !== "legacy" && message.version !== 0) return "it's a kind of transaction this site doesn't know"
  // A swap's v0 message takes accounts from lookup tables the server picks, which can't be read here: those come out
  // undefined, so only an account in plain sight can be the one a check asks for.
  const keys: ReadonlyArray<string | undefined> = message.staticAccounts
  if (keys[0] === signer) return "it has your wallet pay its fee"
  if (!mint) return "this site wasn't built with its USDC mint"
  const ata = async (owner: string, m = mint) =>
    (await findAssociatedTokenPda({ owner: address(owner), mint: address(m), tokenProgram: TOKEN_PROGRAM_ADDRESS }))[0]
  const usdc = await ata(signer)
  const [vaultAuthority] = await getProgramDerivedAddress({ programAddress: address(PROGRAM_ID), seeds: ["vault"] })

  const ours: Array<{ readonly data: Uint8Array; readonly accounts: ReadonlyArray<string | undefined> }> = []
  const swaps: Array<ReadonlyArray<string | undefined>> = []
  let approvals = 0
  for (const ix of message.instructions) {
    const program = keys[ix.programAddressIndex]
    const accounts = (ix.accountIndices ?? []).map((i) => keys[i])
    const data = Uint8Array.from(ix.data ?? [])
    if (program === PROGRAM_ID) ours.push({ data, accounts })
    else if (program === COMPUTE_BUDGET) continue
    // Opening a token account (CreateIdempotent), its rent paid by our fee payer.
    else if (program === ASSOCIATED_TOKEN_PROGRAM_ADDRESS && same(data, [1]) && accounts[0] === keys[0]) continue
    // The approval: the wallet's USDC account lets the Vault's authority move what arrives into the Balance, and nowhere else.
    else if (
      action._tag === "approve" && program === TOKEN_PROGRAM_ADDRESS && data[0] === 4 && data.length === 9 &&
      accounts[0] === usdc && accounts[2] === signer
    ) {
      if (accounts[1] !== vaultAuthority) return "it makes someone else your Deposit Address's delegate"
      approvals++
    } else if (action._tag === "swap" && program === JUPITER) swaps.push(accounts)
    else return `it also calls ${program}`
  }

  const want = async (name: string, args: ReadonlyArray<number>, ...accounts: Wanted["accounts"]): Promise<Wanted> => ({
    data: await anchorData(name, args),
    accounts
  })
  const wallet = [0, signer, "it's for another wallet"] as const
  let wanted: ReadonlyArray<Wanted>
  if (action._tag === "approve") {
    if (approvals !== 1) return "it isn't one approval of your Deposit Address"
    // Its account is opened with the first approval only.
    wanted = ours.length === 0
      ? []
      : [await want("open", mode(action.mode), wallet, [1, keys[0], "it has your wallet pay for your account"])]
  } else if (action._tag === "set_default_mode") wanted = [await want("set_default_mode", mode(action.mode), wallet)]
  else if (action._tag === "set_limits") {
    wanted = [await want("set_limits", [...u64(action.perPurchase), ...u64(action.daily)], wallet)]
  } else if (action._tag === "reclaim") wanted = [await want("reclaim", [ours[0]?.data[8] ?? 0], wallet)]
  else if (action._tag === "withdraw") {
    if (action.fee > MAX_ACCOUNT_CHARGE) return "it charges more than 1 USDC to open that address's USDC account"
    // The server charges what opening the account costs as it prepares this, never more than the charge shown: less
    // if SOL's price moved since, nothing if the account opened meanwhile. Two Luckout instructions: the charge first.
    const head = ours.length === 2 ? ours[0]!.data : undefined
    const charged = head
      ? (head.length === 16 ? Number(new DataView(head.buffer, head.byteOffset + 8).getBigUint64(0, true)) : Infinity)
      : 0
    if (charged > action.fee) return "it charges more than you were shown to open that address's USDC account"
    // To the typed address's USDC account, which may belong to a program (owner off the curve), as the server allows.
    const arrives = await want("withdraw", u64(action.amount - charged), wallet, [
      5,
      await ata(action.to),
      "it sends your money to another address"
    ])
    wanted = charged > 0 ? [await want("withdraw", u64(charged), wallet), arrives] : [arrives]
  } else {
    // ponytail: only the swap's own accounts are checked, not its route: its pools and its minimum out can't be judged
    // here, so a server that was broken into could still lose the value of the token swapped. Bounded by what that
    // token is worth; a Jupiter quote fetched by the browser would bound it further.
    const swap = swaps.length === 1 ? swaps[0]! : undefined
    if (!swap) return `it has ${swaps.length} swaps, not 1`
    if (![signer, await ata(signer, action.mint), usdc].every((k) => swap.includes(k))) {
      return "it swaps from or into another account"
    }
    wanted = [await want("deposit_for", [], [2, usdc, "it deposits from another account"])]
  }

  if (ours.length !== wanted.length) return `it has ${ours.length} instructions for Luckout, not ${wanted.length}`
  for (const [i, w] of wanted.entries()) {
    const ix = ours[i]!
    if (!same(ix.data, w.data)) return "its instruction isn't the one you asked for"
    const wrong = w.accounts.find(([at, a]) => ix.accounts[at] !== a)
    if (wrong) return wrong[2]
  }
  return undefined
}
