"use client"

import type { Owner } from "@/components/admin/owner"
import { AddressLink, Bar, sol } from "@/components/admin/shared"
import { AmountField } from "@/components/amount-field"
import { AddressBox } from "@/components/top-up"
import { shortAccount } from "@/components/avatar"
import { Button } from "@/components/ui/button"
import { Sheet } from "@/components/ui/sheet"
import { api, cancelled, errorMessage, mutate } from "@/lib/api"
import { explorer } from "@/lib/chain"
import { dollars, solField, toLamports, toMicro, usd } from "@/lib/format"
import { useSession } from "@/lib/session"
import type { AdminOverview } from "@luckout/api"
import { isAddress } from "@solana/kit"
import { ArrowRight, Fuel, Plus } from "lucide-react"
import { useEffect, useState } from "react"
import { toast } from "sonner"

// Our two keys that hold money, the fee payer (SOL) and the Pay Wallet (USDC). Fund sends from the owner's own wallet,
// a transfer the panel checks goes exactly where this card says (lib/owner-tx.ts); Withdraw is signed by the server
// and only ever goes back to the owner. Nobody types or pastes an address.

type Key = AdminOverview["keys"][number]
type Move = "fund" | "withdraw"

const COPY = {
  feePayer: { label: "Fee payer", purpose: "Pays all fees and rent. SOL only.", name: "the fee payer" },
  payWallet: {
    label: "Pay Wallet float",
    purpose: "Pays Bitrefill invoices. Refunds owed come out first.",
    name: "the Pay Wallet"
  }
} as const

/** The bar is full at four times the alert line, so the line sits at a quarter. */
export const keyFill = (k: Pick<Key, "balance" | "alertBelow">) => {
  const [balance, line] = [BigInt(k.balance), BigInt(k.alertBelow)]
  return { low: balance < line, fill: line > 0n ? Number((balance * 1000n) / (line * 4n)) / 1000 : 1 }
}

export function KeyTile({ k, owner, ownerAddress }: { k: Key; owner: Owner; ownerAddress: string }) {
  const [open, setOpen] = useState<Move>()
  const [alerting, setAlerting] = useState(false)
  const { low, fill } = keyFill(k)
  const show = amountText(k)
  return (
    <div className="card flex flex-col p-6">
      <div className="flex items-center justify-between gap-3">
        <p className="flex items-center gap-2 font-semibold">
          <Fuel size={18} className="text-muted" aria-hidden="true" />
          {COPY[k.role].label}
        </p>
        <span className={`pill ${low ? "bg-warn-soft! text-warn" : "bg-good-soft! text-good"}`}>
          {low ? "Low" : "OK"}
        </span>
      </div>
      <p className="mt-1 text-sm text-muted">{COPY[k.role].purpose}</p>
      <p className="font-display mt-5 text-4xl font-extrabold tracking-[-0.02em]">{show(k.balance)}</p>
      <div className="mt-3">
        <Bar value={fill} tone={low ? "warn" : "good"} mark={0.25} />
      </div>
      <p className="mt-2 text-xs text-muted">
        Alert under {show(k.alertBelow)}{" "}
        <button
          type="button"
          className="font-semibold text-ink underline underline-offset-2"
          onClick={() => setAlerting(true)}
        >
          Change
        </button>{" "}
        · <AddressLink address={k.address} />
      </p>
      <div className="mt-auto flex flex-wrap gap-2 pt-5">
        <Button size="sm" variant={low ? "primary" : "soft"} onClick={() => setOpen("fund")}>
          <Plus />Fund
        </Button>
        <Button size="sm" variant="soft" disabled={BigInt(k.withdrawable) <= 0n} onClick={() => setOpen("withdraw")}>
          Withdraw
        </Button>
      </div>
      <KeySheet k={k} move={open} owner={owner} ownerAddress={ownerAddress} onClose={() => setOpen(undefined)} />
      <AlertSheet k={k} open={alerting} onClose={() => setAlerting(false)} />
    </div>
  )
}

const ALERT_PICKS = {
  feePayer: [
    { label: "0.1 SOL", micro: 100_000_000 },
    { label: "0.25 SOL", micro: 250_000_000 },
    { label: "0.5 SOL", micro: 500_000_000 }
  ],
  payWallet: [
    { label: "$25", micro: 25_000_000 },
    { label: "$50", micro: 50_000_000 },
    { label: "$100", micro: 100_000_000 }
  ]
} as const

/** Where the card says Low and the admins get an alert: any admin can move it, no wallet needed. */
function AlertSheet({ k, open, onClose }: { k: Key; open: boolean; onClose: () => void }) {
  const { token } = useSession()
  const fee = k.role === "feePayer"
  const [amount, setAmount] = useState("")
  useEffect(() => {
    if (open) setAmount((fee ? solField : dollars)(Number(k.alertBelow)))
  }, [open]) // eslint-disable-line react-hooks/exhaustive-deps
  const units = (fee ? toLamports : toMicro)(amount)
  const show = amountText(k)
  const save = async () => {
    try {
      await mutate({ admin: [] }, (c) => c.admin.alertLine({ payload: { role: k.role, below: units } }), token)
      toast.success(`${COPY[k.role].label}: alert under ${show(units)}`)
      return true
    } catch (e) {
      toast.error(errorMessage(e))
      return false
    }
  }
  return (
    <Sheet
      open={open}
      onOpenChange={(v) => !v && onClose()}
      title={`When ${COPY[k.role].name} is low`}
      description="Under this, the card says Low and the admins get an alert."
    >
      <div className="flex flex-col gap-5">
        <AmountField
          label={`Alert line in ${fee ? "SOL" : "USDC"}`}
          value={amount}
          onChange={setAmount}
          sol={fee}
          picks={ALERT_PICKS[k.role]}
        />
        <Button
          size="lg"
          disabled={!(units > 0) || String(units) === k.alertBelow}
          onClick={async () => (await save()) && onClose()}
        >
          Alert under {units > 0 ? show(units) : "…"}
        </Button>
      </div>
    </Sheet>
  )
}

/** "1.5 SOL" for the fee payer's lamports, "$12.00" for the Pay Wallet's micro-USDC. */
export const amountText = (k: Key) => (v: string | number) => k.role === "feePayer" ? `${sol(v)} SOL` : usd(v)

const FUND_PICKS = {
  feePayer: [
    { label: "0.5 SOL", micro: 500_000_000 },
    { label: "1 SOL", micro: 1_000_000_000 },
    { label: "2 SOL", micro: 2_000_000_000 }
  ],
  payWallet: [
    { label: "$100", micro: 100_000_000 },
    { label: "$500", micro: 500_000_000 },
    { label: "$1,000", micro: 1_000_000_000 }
  ]
} as const

/**
 * Funding or withdrawing one key. Fund signs in the owner's wallet, or shows the key's address to send to from any other
 * wallet (the Pay Wallet's own address: wallets send USDC to its USDC account, which set_pay_wallet makes that wallet's).
 * Withdraw goes to the owner with no wallet, or to another wallet once the owner's wallet signs for exactly that
 * withdrawal (Admin.withdrawRequest, then withdrawApproved).
 */
export function KeySheet({ k, move, owner, ownerAddress, onClose }: {
  k: Key
  move: Move | undefined
  owner: Owner
  ownerAddress: string
  onClose: () => void
}) {
  const { token } = useSession()
  const [amount, setAmount] = useState("")
  // Fund from, or withdraw to, a wallet other than the owner's.
  const [elsewhere, setElsewhere] = useState(false)
  const [dest, setDest] = useState("")
  useEffect(() => {
    if (move) setAmount("")
    setElsewhere(false)
    setDest("")
  }, [move])
  const fee = k.role === "feePayer"
  const units = (fee ? toLamports : toMicro)(amount)
  const show = amountText(k)
  const available = Number(k.withdrawable)
  const funding = move !== "withdraw"
  const destination = dest.trim()
  const destProblem = !elsewhere || funding
    ? undefined
    : destination === ""
    ? "Paste the wallet's address"
    : !isAddress(destination)
    ? "That isn't a Solana address"
    : destination === k.address
    ? `That's ${COPY[k.role].name} itself`
    : undefined
  const ok = units > 0 && (funding || units <= available) && !destProblem
  // Withdrawing elsewhere and funding from the owner both need the owner's wallet here.
  const needsOwner = (funding || elsewhere) && !owner.wallet
  const name = COPY[k.role].name
  // The Pay Wallet's USDC goes to its USDC account, the one the program keeps; the owner's comes from theirs.
  const ours = (fee ? k.address : k.usdcAccount) ?? k.address
  const ownerParty = { label: fee ? "Owner's wallet" : "Owner's USDC", address: ownerAddress }
  const [from, to] = funding
    ? [ownerParty, { label: name, address: ours }]
    : [{ label: name, address: ours }, elsewhere ? { label: "Another wallet", address: destination } : ownerParty]

  const fund = () =>
    owner.sign(
      fee
        ? { _tag: "fund_fee_payer", lamports: units, to: k.address }
        : { _tag: "fund_pay_wallet", amount: units, to: ours },
      `Sending ${show(units)} to ${name}`,
      `${show(units)} sent to ${name}`
    )

  /** To another wallet: the server words the withdrawal, the owner's wallet signs that text, and the server sends it. */
  const withdrawElsewhere = async () => {
    const id = toast.loading(`Withdrawing ${show(units)} from ${name}`, {
      description: `Sign it in ${owner.wallet?.standardWallet.name ?? "the owner's wallet"}.`
    })
    try {
      const request = await api(
        (c) =>
          c.admin.withdrawRequest({
            payload: fee
              ? { _tag: "feePayer", lamports: units, to: destination }
              : { _tag: "payWallet", amount: units, to: destination }
          }),
        token
      )
      const signature = await owner.signText(request.message)
      const sent = await mutate(
        { admin: [] },
        (c) => c.admin.withdrawApproved({ payload: { id: request.id, signature } }),
        token,
        "90 seconds"
      )
      toast.success(`${show(units)} sent to ${shortAccount(destination)}`, {
        id,
        description: undefined,
        action: { label: "View", onClick: () => window.open(explorer(sent.signature), "_blank", "noopener") }
      })
      return true
    } catch (e) {
      if (cancelled(e)) toast("Cancelled in your wallet. Nothing was sent.", { id, description: undefined })
      else toast.error(errorMessage(e), { id, description: undefined })
      return false
    }
  }

  const withdraw = async () => {
    const id = toast.loading(`Withdrawing ${show(units)} from ${name}`)
    try {
      const { signature } = await mutate(
        { admin: [] },
        (c) =>
          c.admin.withdraw({
            payload: fee ? { _tag: "feePayer", lamports: units } : { _tag: "payWallet", amount: units }
          }),
        token,
        "90 seconds"
      )
      toast.success(`${show(units)} sent to the owner`, {
        id,
        action: { label: "View", onClick: () => window.open(explorer(signature), "_blank", "noopener") }
      })
      return true
    } catch (e) {
      toast.error(errorMessage(e), { id })
      return false
    }
  }

  return (
    <Sheet
      open={!!move}
      onOpenChange={(v) => !v && onClose()}
      title={`${funding ? "Fund" : "Withdraw from"} ${name}`}
      description={funding
        ? elsewhere
          ? `${fee ? "SOL" : "USDC"} from any wallet.`
          : fee
          ? "SOL from the owner's wallet."
          : "USDC from the owner's USDC account."
        : elsewhere
        ? `${show(available)} available. The owner's wallet signs for it first.`
        : `${show(available)} available. No wallet needed.`}
    >
      <div className="flex flex-col gap-5">
        <div
          role="radiogroup"
          aria-label={funding ? "Send from" : "Send to"}
          className="grid grid-cols-2 gap-1 rounded-full bg-soft p-1"
        >
          {[false, true].map((other) => (
            <button
              key={String(other)}
              type="button"
              role="radio"
              aria-checked={elsewhere === other}
              onClick={() => setElsewhere(other)}
              className={`h-10 rounded-full text-sm font-semibold transition-colors ${
                elsewhere === other ? "bg-white text-ink shadow-card" : "text-muted hover:text-ink"
              }`}
            >
              {other ? "Another wallet" : funding ? "Owner's wallet" : "To the owner"}
            </button>
          ))}
        </div>
        {funding && elsewhere
          ? (
            <>
              <AddressBox address={k.address} label={`${COPY[k.role].label} address`} size={136} />
              <p className="text-sm text-ink-soft">
                Send only <b className="text-ink">{fee ? "SOL" : "USDC"} on Solana</b>{" "}
                to this address. It shows here within a minute.
              </p>
            </>
          )
          : (
            <KeyMove
              k={k}
              amount={amount}
              setAmount={setAmount}
              funding={funding}
              available={available}
              from={from}
              to={to}
              ok={ok || needsOwner}
              label={needsOwner
                ? "Connect the owner's wallet"
                : !funding && units > available
                ? `Only ${show(available)} available`
                : destProblem ?? `${funding ? "Fund" : "Withdraw"} ${units > 0 ? show(units) : ""}`}
              onGo={async () => {
                if (needsOwner) return owner.connect()
                if (await (funding ? fund() : elsewhere ? withdrawElsewhere() : withdraw())) onClose()
              }}
            >
              {!funding && elsewhere && (
                <label className="flex flex-col gap-1.5">
                  <span className="text-sm font-semibold">Wallet address</span>
                  <input
                    className="field font-mono text-sm!"
                    value={dest}
                    onChange={(e) => setDest(e.target.value)}
                    placeholder={`A Solana wallet for ${fee ? "SOL" : "USDC"}`}
                    autoCapitalize="none"
                    spellCheck={false}
                  />
                </label>
              )}
            </KeyMove>
          )}
      </div>
    </Sheet>
  )
}

/** The amount, where it goes (`children`: what's asked about it), and the button. */
function KeyMove({ k, amount, setAmount, funding, available, from, to, ok, label, onGo, children }: {
  k: Key
  amount: string
  setAmount: (v: string) => void
  funding: boolean
  available: number
  from: { label: string; address: string }
  to: { label: string; address: string }
  ok: boolean
  label: string
  onGo: () => Promise<unknown>
  children?: React.ReactNode
}) {
  const fee = k.role === "feePayer"
  const show = amountText(k)
  return (
    <>
      <AmountField
        label={`Amount in ${fee ? "SOL" : "USDC"}`}
        value={amount}
        onChange={setAmount}
        sol={fee}
        picks={funding
          ? FUND_PICKS[k.role]
          : [
            { label: "Half", micro: Math.floor(available / 2) },
            { label: `All ${show(available)}`, micro: available }
          ]}
      />
      {children}
      <div className="flex items-center gap-3 rounded-[1.25rem] bg-soft p-4 text-sm">
        <Party {...from} />
        <ArrowRight size={16} className="shrink-0 text-muted" aria-hidden="true" />
        <Party {...to} />
      </div>
      <Button size="lg" disabled={!ok} onClick={onGo}>
        {label}
      </Button>
    </>
  )
}

function Party({ label, address }: { label: string; address: string }) {
  return (
    <p className="min-w-0 flex-1">
      <span className="block font-semibold text-ink first-letter:uppercase">{label}</span>
      <span className="text-muted" title={address}>{address ? shortAccount(address) : "…"}</span>
    </p>
  )
}
