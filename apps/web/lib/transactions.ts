"use client"

import { PreparedTransaction } from "@luckout/api"
import { useSignTransaction, useWallets } from "@privy-io/react-auth/solana"
import { useCallback } from "react"
import { api, TimedOut } from "./api"
import { cluster, USDC_MINT } from "./chain"
import { type CustomerAction, customerTxProblem } from "./customer-tx"
import { useSession } from "./session"

const fromBase64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
const toBase64 = (b: Uint8Array) => btoa(String.fromCharCode(...b))

/**
 * Signs a transaction our server prepared and sends it (ADR-0015). Every endpoint that answers a `PreparedTransaction`
 * (`/deposits/approval`, `/transactions/*`, `/topup/swap`) is finished with it:
 *
 *   const submit = useSubmitPrepared()
 *   const prepared = await api((c) => c.deposits.withdrawal({ payload: { amount, to, fee } }), token)
 *   const signature = await submit(prepared, { _tag: "withdraw", amount, to, fee })
 *
 * The customer's wallet signs it only if it does exactly what they tapped (customer-tx.ts); otherwise nothing is sent.
 * Their Privy wallet signs with no prompt, then `/transactions/submit` has our fee payer co-sign exactly those bytes
 * (so the customer needs no SOL) and waits until it lands. Privy signs the wire bytes as they are, so legacy and v0
 * transactions (a swap) both work. Resolves the transaction's signature; rejects with the reason if the program
 * refused it, and never sends anything twice.
 */
export function useSubmitPrepared() {
  const { accountId, token } = useSession()
  const { wallets } = useWallets()
  const { signTransaction } = useSignTransaction()
  return useCallback(async (prepared: Pick<PreparedTransaction, "transaction" | "token">, expected: CustomerAction) => {
    const wallet = wallets.find((w) => w.address === accountId)
    if (!wallet) throw new Error("Your wallet is still loading. Try again.")
    const problem = await customerTxProblem(prepared.transaction, expected, wallet.address, USDC_MINT).catch(() =>
      "it can't be read"
    )
    if (problem) throw new Error(`Nothing was sent: ${problem}.`)
    const { signedTransaction } = await signTransaction({
      transaction: fromBase64(prepared.transaction),
      wallet,
      // Privy knows no local validator; the chain only names where it's headed.
      ...(cluster === "localnet" ? {} : { chain: `solana:${cluster}` as const }),
      options: { uiOptions: { showWalletUIs: false } }
    })
    const payload = new PreparedTransaction({ transaction: toBase64(signedTransaction), token: prepared.token })
    try {
      return (await api((c) => c.deposits.submit({ payload }), token, "90 seconds")).signature
    } catch (e) {
      if (e instanceof TimedOut) {
        throw new Error(`${e.message} It may still go through, so check your balance before trying again.`)
      }
      throw e
    }
  }, [wallets, accountId, signTransaction, token])
}
