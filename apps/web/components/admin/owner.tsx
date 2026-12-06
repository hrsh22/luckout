"use client"

import { AddressLink } from "@/components/admin/shared"
import { shortAccount } from "@/components/avatar"
import { Button } from "@/components/ui/button"
import { api, cancelled, errorMessage, invalidate } from "@/lib/api"
import { cluster, explorer } from "@/lib/chain"
import { ownerTxProblem, PROGRAM_ID } from "@/lib/owner-tx"
import { useSession } from "@/lib/session"
import { oneAtATime } from "@/lib/utils"
import type { AdminOverview, OwnerAction } from "@luckout/api"
import { useConnectWallet } from "@privy-io/react-auth"
import { useSignMessage, useSignTransaction, useWallets } from "@privy-io/react-auth/solana"
import { CircleAlert, ShieldCheck, Wallet } from "lucide-react"
import { toast } from "sonner"

// The owner is one key in our own wallet (Phantom or similar), never on the server (ADR-0015). The server prepares
// each owner transaction with the owner paying its fee and signing alone; the panel checks it is exactly what was asked
// (lib/owner-tx.ts), then the owner's wallet, connected here through Privy, signs it in its own prompt, and
// /admin/owner/send sends what the wallet returned. A wallet may add its own checks before signing (Phantom's
// Lighthouse instructions): nobody else signs, so nothing breaks.

const fromBase64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
const toBase64 = (b: Uint8Array) => btoa(String.fromCharCode(...b))

export type Owner = ReturnType<typeof useOwner>

export function useOwner(o: AdminOverview) {
  const { token } = useSession()
  const { wallets } = useWallets()
  const { connectWallet } = useConnectWallet()
  const { signTransaction } = useSignTransaction()
  const { signMessage } = useSignMessage()
  const wallet = wallets.find((w) => w.address === o.program.owner)
  const proposed = wallets.find((w) => w.address === o.program.pendingOwner)
  // Owner transactions go to the program this site was built for, never to one the server reports.
  const elsewhere = o.program.id !== PROGRAM_ID
  const connect = () =>
    connectWallet({
      walletChainType: "solana-only",
      description: `Connect the owner's wallet, ${shortAccount(o.program.owner)}.`
    })

  /** Has `signer` (the owner by default) sign `action`, says how it went with an explorer link, and refreshes. True if it landed. */
  const sign = (action: OwnerAction, pending: string, done: string, signer = o.program.owner) =>
    oneAtATime(async () => {
      const w = wallets.find((x) => x.address === signer)
      if (elsewhere || !w) {
        toast.error(elsewhere ? "Owner actions are off" : `Connect ${shortAccount(signer)} first`)
        return false
      }
      const id = toast.loading(pending, { description: `Approve it in ${w.standardWallet.name}.` })
      try {
        const prepared = await api((c) => c.admin.owner({ payload: action }), token)
        const problem = await ownerTxProblem(prepared.transaction, action, signer, o.program.usdcMint)
        if (problem) throw new Error(`Not signed: the server's transaction is wrong (${problem}).`)
        const { signedTransaction } = await signTransaction({
          transaction: fromBase64(prepared.transaction),
          wallet: w,
          ...(cluster === "localnet" ? {} : { chain: `solana:${cluster}` as const })
        })
        const { signature } = await api(
          (c) => c.admin.ownerSend({ payload: { transaction: toBase64(signedTransaction) } }),
          token,
          "90 seconds"
        )
        toast.success(done, {
          id,
          description: undefined,
          action: { label: "View", onClick: () => window.open(explorer(signature), "_blank", "noopener") }
        })
        return true
      } catch (e) {
        if (cancelled(e)) toast("Cancelled in your wallet. Nothing was sent.", { id, description: undefined })
        else toast.error(errorMessage(e), { id, description: undefined })
        return false
      } finally {
        await invalidate({ admin: [], shopStatus: [] })
      }
    })

  /**
   * The owner's wallet signs `text` as it shows it (a withdrawal to another wallet, Admin.withdrawRequest): its
   * signature, base64. Throws if the owner's wallet isn't here or the site is built for another program.
   */
  const signText = async (text: string) => {
    if (elsewhere) throw new Error("Owner actions are off")
    if (!wallet) throw new Error(`Connect ${shortAccount(o.program.owner)} first`)
    const { signature } = await signMessage({ message: new TextEncoder().encode(text), wallet })
    return toBase64(signature)
  }

  /** Runs `f` (which opens what the action will do) once the owner's wallet is here; otherwise says why not. */
  const asOwner = (f: () => void) => () =>
    elsewhere
      ? toast.error("Owner actions are off", {
        description: `The server reports program ${o.program.id}; this site is built for ${PROGRAM_ID}.`
      })
      : wallet
      ? f()
      : toast("That needs the owner's wallet", {
        description: o.program.owner,
        action: { label: "Connect", onClick: connect }
      })

  return { wallet, proposed, elsewhere, connect, sign, signText, asOwner, wallets }
}

/**
 * What the owner must see on every page with owner actions: a site built for another program (owner actions are off),
 * and an owner change waiting to be accepted. Which wallet signs, or connecting it, is the sidebar's.
 */
export function OwnerBanner({ o, owner }: { o: AdminOverview; owner: Owner }) {
  const pending = o.program.pendingOwner
  if (owner.elsewhere) {
    return (
      <p
        role="alert"
        className="flex items-start gap-3 rounded-[1.5rem] bg-bad-soft p-5 text-[15px] font-medium text-bad"
      >
        <CircleAlert size={20} className="mt-0.5 shrink-0" aria-hidden="true" />
        <span>
          The server reports program {o.program.id}, but this site is built for{" "}
          {PROGRAM_ID}. Owner actions are off until they match: check the server's SOLANA_PROGRAM_ID and the site's
          NEXT_PUBLIC_SOLANA_PROGRAM_ID.
        </span>
      </p>
    )
  }
  if (!pending) return null
  if (owner.proposed) {
    return (
      <div className="flex flex-col gap-4 rounded-[1.5rem] bg-lilac-soft p-5 sm:flex-row sm:items-center">
        <p className="flex flex-1 items-start gap-3 text-[15px]">
          <ShieldCheck size={20} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span>
            <b>{shortAccount(pending)}</b> ({owner.proposed.standardWallet.name}) is proposed as the new owner.
          </span>
        </p>
        <Button
          onClick={() =>
            void owner.sign({ _tag: "accept_owner" }, "Accepting ownership", "You own the program now", pending)}
        >
          Accept ownership
        </Button>
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-4 rounded-[1.5rem] bg-lilac-soft p-5 sm:flex-row sm:items-center">
      <p className="flex flex-1 items-start gap-3 text-[15px]">
        <ShieldCheck size={20} className="mt-0.5 shrink-0" aria-hidden="true" />
        <span>
          <AddressLink address={pending} /> is proposed as the new owner. Connect it here to accept.
        </span>
      </p>
      <div className="flex flex-wrap gap-2">
        <Button variant="light" onClick={owner.connect}>
          <Wallet />Connect it
        </Button>
        {owner.wallet && (
          <Button
            variant="light"
            onClick={() =>
              void owner.sign(
                { _tag: "propose_owner", newOwner: null },
                "Withdrawing the proposal",
                "Proposal withdrawn"
              )}
          >
            Withdraw the proposal
          </Button>
        )}
      </div>
    </div>
  )
}
