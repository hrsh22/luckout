// Checks an owner transaction before the owner's wallet sees it. The server builds every one, so a server that was broken
// into could otherwise slip its own key in as the new owner, operator or Pay Wallet, or add an instruction of its own
// that the owner's signature would carry. The owner's wallet pays its fee and is its only signer, so the wallet may add
// its own checks before signing (Phantom does). Each one must be exactly the instruction the admin asked for, to the
// program this site was built for, with nothing else but compute settings and the opening of a USDC account at the
// owner's cost; an upgrade, exactly one upgrade of this program from the buffer the admin checked; funding our fee payer
// or the Pay Wallet, exactly one transfer of that amount from the owner to the address the panel showed. No `@/`
// imports, so `node --test` can load it.

import type { OwnerAction } from "@luckout/api"
import { ASSOCIATED_TOKEN_PROGRAM_ADDRESS, findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token"
import {
  address,
  getAddressEncoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getProgramDerivedAddress,
  getTransactionDecoder
} from "@solana/kit"

/** The program this site was built for: NEXT_PUBLIC_SOLANA_PROGRAM_ID, or the devnet program the IDL names. */
export const PROGRAM_ID = process.env.NEXT_PUBLIC_SOLANA_PROGRAM_ID || "4Tziwbh1vEDremxPViXgEa91FP3Nv4hUyNmLXMzRK2Z3"

export const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111"
const LOADER = "BPFLoaderUpgradeab1e11111111111111111111111"
const SYSTEM = "11111111111111111111111111111111"

export const u64 = (n: number | bigint | string) => {
  const b = new Uint8Array(8)
  new DataView(b.buffer).setBigUint64(0, BigInt(n), true)
  return [...b]
}
export const u32 = (n: number) => [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff]
const key = (a: string) => [...getAddressEncoder().encode(address(a))]
const option = (bytes: Array<number> | undefined) => bytes ? [1, ...bytes] : [0]

/** An instruction's data, as Anchor codes it: sha256("global:<name>")'s first 8 bytes, then `args` in Borsh. */
export async function anchorData(name: string, args: ReadonlyArray<number>): Promise<Uint8Array> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`global:${name}`)))
  return Uint8Array.from([...hash.subarray(0, 8), ...args])
}

/** The owner action's instruction data. */
export async function instructionData(action: OwnerAction): Promise<Uint8Array> {
  const args = action._tag === "set_paused"
    ? [action.paused ? 1 : 0]
    : action._tag === "set_cashback_cap"
    ? [...option(action.fixed === null ? undefined : u64(action.fixed)), ...u32(action.reserveBps)]
    : action._tag === "set_repay_cap"
    ? u64(action.daily)
    : action._tag === "set_min_lucky_checkout" || action._tag === "fund_reserve" ||
        action._tag === "withdraw_reserve" || action._tag === "withdraw_proceeds"
    ? u64(action.amount)
    : action._tag === "set_operator"
    ? key(action.operator)
    : action._tag === "propose_owner"
    ? option(action.newOwner === null ? undefined : key(action.newOwner))
    : action._tag === "set_guardian"
    ? option(action.guardian === null ? undefined : key(action.guardian))
    : action._tag === "set_verifier"
    ? option(action.verifier === null ? undefined : key(action.verifier))
    : [] // set_pay_wallet and accept_owner take none; an upgrade and the fund_ transfers aren't the program's
  return anchorData(action._tag, args)
}

/** A prepared transaction's message (base64, as the server sends it). */
export const decodeMessage = (transaction: string) =>
  getCompiledTransactionMessageDecoder().decode(
    getTransactionDecoder().decode(getBase64Encoder().encode(transaction)).messageBytes
  )

export const same = (a: ArrayLike<number> | undefined, b: ArrayLike<number>) =>
  !!a && a.length === b.length && Array.from(b).every((x, i) => a[i] === x)

/**
 * Why `transaction` (base64, as the server prepared it) isn't safe for `signer` to sign for `action`, or undefined if it
 * is. `mint` is the program's USDC, for the Pay Wallet's USDC account.
 */
export async function ownerTxProblem(
  transaction: string,
  action: OwnerAction,
  signer: string,
  mint: string
): Promise<string | undefined> {
  const message = decodeMessage(transaction)
  // Ours are legacy: every account in plain sight, none from a lookup table.
  if (message.version !== "legacy") return "it isn't a plain transaction"
  const keys = message.staticAccounts
  if (keys[0] !== signer) return "it has another wallet pay its fee"
  // Checked last, so a wrong signer in the instruction says so first.
  const alone = message.header.numSignerAccounts === 1 ? undefined : "it needs a signature besides your wallet's"
  if (action._tag === "upgrade") {
    const ixs = message.instructions.filter((ix) => keys[ix.programAddressIndex] !== COMPUTE_BUDGET)
    const ix = ixs[0]
    if (ixs.length !== 1 || !ix || keys[ix.programAddressIndex] !== LOADER || !same(ix.data, [3, 0, 0, 0])) {
      return "it isn't one upgrade"
    }
    // Program data, program, buffer, where the buffer's rent goes, the rent and clock sysvars, the upgrade authority.
    const a = (ix.accountIndices ?? []).map((i) => keys[i])
    const [programData] = await getProgramDerivedAddress({
      programAddress: address(LOADER),
      seeds: [getAddressEncoder().encode(address(PROGRAM_ID))]
    })
    if (a[0] !== programData || a[1] !== PROGRAM_ID) return "it upgrades another program"
    if (a[2] !== action.buffer) return "it takes another buffer"
    if (a[6] !== signer) return "it's for another signer"
    if (a[3] !== signer) return "it sends the buffer's rent elsewhere"
    return alone
  }
  if (action._tag === "fund_fee_payer" || action._tag === "fund_pay_wallet") {
    const ixs = message.instructions.filter((ix) => keys[ix.programAddressIndex] !== COMPUTE_BUDGET)
    const ix = ixs[0]
    if (ixs.length !== 1 || !ix) return "it isn't one transfer"
    const program = keys[ix.programAddressIndex]
    const a = (ix.accountIndices ?? []).map((i) => keys[i])
    if (action._tag === "fund_fee_payer") {
      // System transfer: from, to.
      if (program !== SYSTEM || !same(ix.data, [...u32(2), ...u64(action.lamports)])) {
        return "it isn't the transfer you asked for"
      }
      if (a[0] !== signer) return "it's for another signer"
      if (a[1] !== action.to) return "it sends the money to another account"
      return alone
    }
    // TransferChecked: from, mint, to, authority; the amount, then USDC's 6 decimals.
    const [usdc] = await findAssociatedTokenPda({
      owner: address(signer),
      mint: address(mint),
      tokenProgram: TOKEN_PROGRAM_ADDRESS
    })
    if (program !== TOKEN_PROGRAM_ADDRESS || !same(ix.data, [12, ...u64(action.amount), 6])) {
      return "it isn't the transfer you asked for"
    }
    if (a[3] !== signer || a[0] !== usdc) return "it's for another signer"
    if (a[1] !== mint) return "it sends another token"
    if (a[2] !== action.to) return "it sends the money to another account"
    return alone
  }
  const ours = message.instructions.filter((ix) => keys[ix.programAddressIndex] === PROGRAM_ID)
  for (const ix of message.instructions) {
    const program = keys[ix.programAddressIndex]
    if (program === PROGRAM_ID || program === COMPUTE_BUDGET) continue
    // Opening a USDC account (CreateIdempotent), funded by the owner.
    if (
      program === ASSOCIATED_TOKEN_PROGRAM_ADDRESS && same(ix.data, [1]) &&
      keys[ix.accountIndices?.[0] ?? -1] === keys[0]
    ) continue
    return `it also calls ${program}`
  }
  if (ours.length !== 1) return `it has ${ours.length} instructions for the program, not 1`
  const ix = ours[0]!
  if (!same(ix.data, await instructionData(action))) return "its instruction isn't the one you asked for"
  const accounts = (ix.accountIndices ?? []).map((i) => keys[i])
  if (accounts[0] !== signer) return "it's for another signer"
  // The program lets Proceeds go to the Pay Wallet too: "to you" means the owner's own USDC account, nowhere else.
  if (action._tag === "withdraw_reserve" || (action._tag === "withdraw_proceeds" && action.to === "owner")) {
    // OwnerPayout: owner, config, vault, vault authority, to, token program.
    const [usdc] = await findAssociatedTokenPda({
      owner: address(signer),
      mint: address(mint),
      tokenProgram: TOKEN_PROGRAM_ADDRESS
    })
    if (accounts[4] !== usdc) return "it sends the money to another account"
  }
  if (action._tag === "set_pay_wallet") {
    const [usdc] = await findAssociatedTokenPda({
      owner: address(action.payWallet),
      mint: address(mint),
      tokenProgram: TOKEN_PROGRAM_ADDRESS
    })
    if (accounts[2] !== usdc) return "it names another Pay Wallet"
  }
  return alone
}
