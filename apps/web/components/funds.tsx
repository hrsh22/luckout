"use client"

import { AmountField } from "@/components/amount-field"
import { HelpLink } from "@/components/help-link"
import { AddressBox, TopUp } from "@/components/top-up"
import { Button } from "@/components/ui/button"
import { Sheet } from "@/components/ui/sheet"
import { useWalletActions } from "@/lib/actions"
import { errorMessage, failure, invalidate } from "@/lib/api"
import { dollars, toMicro, usd, usdUp } from "@/lib/format"
import { modeName } from "@/lib/modes"
import { pendingMode, setPendingMode } from "@/lib/onboarding"
import { dataOf, useDepositAddress, useProgram, useTopUpAssets, useWithdrawalFee } from "@/lib/queries"
import { useSession } from "@/lib/session"
import { solanaPayUri, tapsFor, withdrawProblem } from "@/lib/top-up-quote"
import { LoaderCircle } from "lucide-react"
import { useEffect, useRef, useState } from "react"

export { AmountField }

type Tab = "solana" | "chain"

/** Add funds without leaving the page, as a sheet. `need` is what's missing for a card. */
export function AddFundsSheet({ open, onOpenChange, need, tab = "solana" }: {
  open: boolean
  onOpenChange: (o: boolean) => void
  need?: number
  tab?: Tab
}) {
  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      title="Add funds"
      description={need ? `You need ${usdUp(need)} more for this card.` : undefined}
    >
      <AddFundsPanel key={`${need ?? 0}-${tab}`} need={need} tab={tab} onDone={(ok) => ok && onOpenChange(false)} onContinue={() => onOpenChange(false)} />
    </Sheet>
  )
}

/**
 * Adding funds (ADR-0015): the one-time approval first, then the Deposit Address for USDC and USDT on Solana, or a
 * 1Click Top-Up from another chain. Money arrives by itself, so `onContinue` lets the customer go on without waiting;
 * `onDone(true)` runs once their balance has grown.
 */
export function AddFundsPanel({ need, onDone, onContinue, tab: first = "solana" }: {
  need?: number | undefined
  onDone: (ok: boolean) => void
  onContinue?: () => void
  tab?: Tab
}) {
  const { account, token } = useSession()
  const approved = dataOf(useDepositAddress(token))?.approved === true
  const [tab, setTab] = useState<Tab>(first)

  // The balance when this opened; once it grows, the money has landed.
  const balance = account === undefined ? undefined : Number(account?.balance ?? 0)
  const start = useRef<number | undefined>(undefined)
  const done = useRef(onDone)
  done.current = onDone
  useEffect(() => {
    if (balance === undefined) return
    if (start.current === undefined) start.current = balance
    else if (balance > start.current) {
      start.current = balance
      done.current(true)
    }
  }, [balance])

  return (
    <div className="flex flex-col gap-6">
      {/* A Top-Up from another chain lands at the Deposit Address too: it needs the approval first. */}
      {approved && (
        <div role="tablist" className="flex rounded-full bg-soft p-1">
          {(["solana", "chain"] as const).map((t) => (
            <button
              key={t}
              role="tab"
              type="button"
              aria-selected={tab === t}
              onClick={() => setTab(t)}
              className="h-10 flex-1 rounded-full text-sm font-semibold text-muted transition-colors aria-selected:bg-white aria-selected:text-ink aria-selected:shadow-card"
            >
              {t === "solana" ? "On Solana" : "From another chain"}
            </button>
          ))}
        </div>
      )}
      {approved && tab === "chain" ? <TopUp need={need} onContinue={onContinue} /> : <DepositPanel need={need} onContinue={onContinue} />}
      <p className="text-sm text-muted"><HelpLink href="/docs/add-funds">All ways to add funds</HelpLink></p>
    </div>
  )
}

/**
 * The customer's Deposit Address: their own Solana address, where USDC moves into their Balance by itself (ADR-0015).
 * Before the one-time approval, the approval. After it, the address with its QR, what's waiting there, and a tap for
 * any USDT or ORE there.
 */
export function DepositPanel({ need, onContinue }: { need?: number | undefined; onContinue?: (() => void) | undefined }) {
  const { accountId, account, token, refresh } = useSession()
  const actions = useWalletActions()
  const deposit = useDepositAddress(token)
  const usdcMint = dataOf(useProgram())?.usdcMint
  const assets = dataOf(useTopUpAssets(token)) ?? []
  const [busy, setBusy] = useState<string>()

  // Deposits land by themselves: each time the address is read again, so is the balance.
  const readAt = deposit._tag === "Success" ? deposit.timestamp : undefined
  useEffect(() => {
    if (readAt) refresh().catch(() => {})
  }, [readAt, refresh])

  if (!accountId) return null
  const d = dataOf(deposit)
  if (!d) {
    return deposit._tag === "Failure"
      ? (
        <div className="flex flex-col items-start gap-2">
          <p role="alert" className="text-sm font-medium text-bad">Couldn't read your Deposit Address. {errorMessage(failure(deposit))}</p>
          <Button variant="light" size="sm" loading={deposit.waiting} onClick={() => void invalidate({ depositAddress: [] })}>Try again</Button>
        </div>
      )
      : <span className="skeleton h-40 rounded-[1.5rem]" />
  }

  const after = async (key: string, f: () => Promise<boolean>) => {
    setBusy(key)
    const ok = await f()
    await invalidate({ depositAddress: [] })
    setBusy(undefined)
    return ok
  }

  if (!d.approved) {
    // A new customer's account opens on the mode they chose in Welcome (or here, on Wallet).
    const mode = account?.default_mode ?? pendingMode(accountId) ?? "normal"
    const approve = () => after("approve", () => actions.approve(mode)).then((ok) => ok && setPendingMode(accountId, undefined))
    return (
      <div className="flex flex-col gap-4">
        {account
          ? (
            <p>Another app replaced your Deposit Address's approval. Until you approve again, deposits wait there, still yours.</p>
          )
          : (
            <p>
              One tap sets up your <b>Deposit Address</b>, your own Solana address. Default mode: {modeName(mode)}. No fee.
            </p>
          )}
        {d.waiting > 0 && <p className="text-sm font-medium">{usd(d.waiting)} USDC is waiting there: it moves in once you approve.</p>}
        <Button size="lg" className="self-start" loading={busy === "approve"} disabled={!!busy} onClick={() => void approve()}>
          {account ? "Approve it again" : "Set up deposits"}
        </Button>
      </div>
    )
  }

  const taps = tapsFor(d.held, assets)
  return (
    <div className="flex flex-col gap-4">
      <p>
        Send USDC or USDT <b>on Solana</b>.
        {need ? <> At least <b>{usdUp(Math.max(need, 1_000_000))}</b> for this card.</> : null}
      </p>
      <AddressBox address={d.address} qr={usdcMint ? solanaPayUri(d.address, usdcMint) : d.address} label="QR code of your Deposit Address" />
      <ul className="flex list-disc flex-col gap-1.5 pl-5 text-sm text-ink-soft">
        <li>USDC lands by itself in a minute or two. Minimum 1 USDC.</li>
        <li>USDT{assets.some((a) => a.swap && a.symbol === "ORE") ? " or ORE" : ""} needs one tap here once it arrives.</li>
        <li>Solana network only. Other networks: use From another chain.</li>
      </ul>

      {d.waiting >= 1_000_000
        ? (
          <p className="flex items-center gap-2 rounded-2xl bg-soft p-3 text-sm font-medium" aria-live="polite">
            <LoaderCircle size={16} className="shrink-0 animate-spin" aria-hidden="true" />
            {usd(d.waiting)} USDC arrived, moving into your balance.
          </p>
        )
        : d.waiting > 0 && (
          <p className="rounded-2xl bg-soft p-3 text-sm" aria-live="polite">
            {usd(d.waiting)} USDC is here, under the 1 USDC minimum. It moves in once more arrives.
          </p>
        )}

      {taps.map((t) => (
        <div key={t.held.assetId} className="flex flex-col gap-2 rounded-2xl bg-gold-soft p-4 text-gold-ink">
          <p>
            <b>{t.amount} {t.held.symbol}</b> arrived{t.usd !== undefined ? ` (about ${usd(Math.floor(t.usd * 1e6))})` : ""}.
          </p>
          {t.enough
            ? (
              <>
                <Button
                  size="sm"
                  variant="light"
                  className="self-start"
                  loading={busy === t.held.assetId}
                  disabled={!!busy}
                  onClick={() => void after(t.held.assetId, () => actions.swap(t.held))}
                >
                  Swap to USDC
                </Button>
              </>
            )
            : <p className="text-sm">Under the $1 minimum swap. Send a little more.</p>}
        </div>
      ))}

      {onContinue && (
        <div className="flex flex-col gap-2 rounded-2xl bg-soft p-3 text-sm">
          <p>No need to wait: it lands by itself.</p>
          <Button size="sm" className="self-start" onClick={onContinue}>Continue</Button>
        </div>
      )}
    </div>
  )
}

export function WithdrawSheet({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const { account, accountId, token } = useSession()
  const actions = useWalletActions()
  const [amount, setAmount] = useState("")
  const [to, setTo] = useState("")
  const [busy, setBusy] = useState(false)
  const balance = Number(account?.balance ?? 0)
  const micro = toMicro(amount)
  const address = to.trim()
  // A wallet that has never held USDC has no USDC account: opening one comes out of the withdrawal.
  const feeRead = useWithdrawalFee(token, address && !withdrawProblem(address, accountId) ? address : undefined)
  const fee = dataOf(feeRead)?.fee
  const problem = address
    ? withdrawProblem(address, accountId) ?? (feeRead._tag === "Failure" && fee === undefined ? errorMessage(failure(feeRead)) : undefined)
    : undefined
  const short = fee !== undefined && fee > 0 && micro > 0 && micro <= fee

  useEffect(() => {
    if (open) setAmount(dollars(balance))
  }, [open, balance])

  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      title="Withdraw"
      description="USDC to any Solana address, a wallet or an exchange."
    >
      <div className="flex flex-col gap-4">
        <AmountField
          label="Amount to withdraw in USDC"
          value={amount}
          onChange={setAmount}
          picks={[{ label: "Half", micro: Math.floor(balance / 2) }, { label: `All ${usd(balance)}`, micro: balance }].filter((p) => p.micro > 0)}
        />
        <div className="flex flex-col gap-2">
          <label htmlFor="withdraw-to" className="text-sm font-semibold text-muted">To this Solana address</label>
          <input
            id="withdraw-to"
            className="field font-mono text-sm"
            value={to}
            onChange={(e) => setTo(e.target.value)}
            aria-invalid={!!problem}
            placeholder="Solana address"
            spellCheck={false}
            autoComplete="off"
            autoCapitalize="off"
          />
          {problem
            ? <p role="alert" className="text-sm font-medium text-bad">{problem}</p>
            : address && fee === undefined
            ? <p className="text-sm text-muted">Checking this address…</p>
            : fee
            ? (
              <p className={`text-sm ${short ? "font-medium text-bad" : ""}`} aria-live="polite">
                This wallet has never held USDC: check the address. Opening its USDC account costs <b>{usd(fee)}</b>, taken
                from this withdrawal{micro > fee ? <>, so {usd(micro - fee)} arrives.</> : ". Withdraw more than that."}
              </p>
            )
            : <p className="text-sm text-muted">Check the address: transfers can't be undone. No fee.</p>}
        </div>
        <Button
          size="lg"
          loading={busy}
          disabled={busy || !(micro > 0) || micro > balance || !address || !!problem || fee === undefined || short}
          onClick={async () => {
            setBusy(true)
            if (await actions.withdraw(micro, address, fee ?? 0)) {
              setTo("")
              onOpenChange(false)
            }
            setBusy(false)
          }}
        >
          {micro > balance ? `Your balance is ${usd(balance)}` : `Withdraw ${micro > 0 ? usd(micro) : ""}`}
        </Button>
      </div>
    </Sheet>
  )
}
