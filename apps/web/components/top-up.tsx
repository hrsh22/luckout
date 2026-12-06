"use client"

import { Qr } from "@/components/qr"
import { chainLabel, TokenMark } from "@/components/token-picker"
import { Button } from "@/components/ui/button"
import { api, errorMessage, failure, invalidate } from "@/lib/api"
import { cluster } from "@/lib/chain"
import { tokenAmount, usd } from "@/lib/format"
import { refundAddress, setRefundAddress } from "@/lib/onboarding"
import { dataOf, orIdle, readFamily, useKept } from "@/lib/queries"
import { useSession } from "@/lib/session"
import { minimumOf } from "@/lib/top-up-quote"
import type { TopUpAsset, TopUpQuote } from "@luckout/api"
import { useAtomValue } from "@effect/atom-react"
import { ArrowLeft, Circle, CircleCheck, Copy, LoaderCircle, QrCode } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"

// Top-Ups from other chains (ADR-0015): a 1Click quote that swaps whatever arrives above its minimum (FLEX_INPUT)
// into USDC at the customer's Deposit Address, where it moves into their Balance by itself. 1Click refunds to the
// address the customer gives on the source chain, not to the sender, so an exchange can send it.

const FINAL = new Set(["SUCCESS", "REFUNDED", "FAILED"])

/** A transfer's network fee on each chain, roughly: the sender pays it, not Luckout. */
const FEES: Record<string, string> = {
  base: "under $0.01",
  arb: "under $0.01",
  pol: "under $0.01",
  sol: "under $0.01",
  near: "under $0.01",
  bsc: "about $0.02",
  eth: "varies, often $0.50 or more"
}

/** What a refund address looks like on each chain, as the field's hint. */
const PLACEHOLDERS: Record<string, string> = {
  eth: "0x…",
  arb: "0x…",
  base: "0x…",
  pol: "0x…",
  bsc: "0x…",
  tron: "T…",
  btc: "bc1…",
  near: "you.near",
  sol: "Your Solana address"
}

export const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })

export const copy = (text: string, what: string) =>
  navigator.clipboard.writeText(text).then(
    () => toast.success(`${what} copied`),
    () => toast.error("Couldn't copy. Select and copy it.")
  )

/**
 * An address to copy, or to scan with a phone wallet or exchange app. The QR shows on wider screens, where the money
 * usually comes from a phone; on a phone it's a tap away. `qr` is what the code holds, if not the address.
 */
export function AddressBox({ address, qr = address, memo, label, size = 152 }: {
  address: string
  qr?: string
  memo?: string | undefined
  label: string
  size?: number
}) {
  const [showQr, setShowQr] = useState(false)
  return (
    <div className="flex flex-col gap-4 rounded-[1.5rem] bg-soft p-4 sm:flex-row sm:items-center sm:gap-5">
      <div className={`${showQr ? "flex" : "hidden"} flex-col items-center gap-2 sm:flex`}>
        <Qr value={qr} size={size} label={label} />
        <span className="hidden text-xs font-medium text-muted sm:block">Scan with your phone</span>
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        <p className="font-mono text-[15px] leading-snug break-all text-ink select-all">{address}</p>
        {memo && (
          <p className="text-sm">
            Memo (required): <span className="font-mono select-all">{memo}</span>
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={() => copy(address, "Address")}>
            <Copy />Copy address
          </Button>
          {memo && (
            <Button variant="light" size="sm" onClick={() => copy(memo, "Memo")}>
              <Copy />Copy memo
            </Button>
          )}
          <Button
            variant="light"
            size="sm"
            className="sm:hidden"
            aria-expanded={showQr}
            onClick={() => setShowQr(!showQr)}
          >
            <QrCode />
            {showQr ? "Hide QR" : "QR code"}
          </Button>
        </div>
      </div>
    </div>
  )
}

/** Back a step inside a flow. */
export const Back = ({ onClick, children = "Back" }: { onClick: () => void; children?: React.ReactNode }) => (
  <button
    type="button"
    onClick={onClick}
    className="-mb-1 inline-flex items-center gap-1.5 self-start text-sm font-semibold text-muted hover:text-ink"
  >
    <ArrowLeft size={16} aria-hidden="true" />
    {children}
  </button>
)

/** A step's title, focused when it opens so a screen reader (and the scroll) starts there. */
export function StepTitle({ children, sub }: { children: React.ReactNode; sub?: React.ReactNode }) {
  const ref = useRef<HTMLHeadingElement>(null)
  useEffect(() => ref.current?.focus({ preventScroll: false }), [])
  return (
    <div className="min-w-0">
      <h3
        ref={ref}
        tabIndex={-1}
        className="font-display text-[26px] leading-tight font-extrabold tracking-[-0.02em] outline-none"
      >
        {children}
      </h3>
      {sub && <p className="mt-1 text-ink-soft">{sub}</p>}
    </div>
  )
}

const preview = readFamily(
  (k: { token: string; assetId: string; micro: number; refundTo: string }) => (c) =>
    c.topup.quote({ payload: { originAsset: k.assetId, usdc: k.micro, refundTo: k.refundTo, dry: true } }),
  { stale: "30 seconds" }
)

/** A live price while the amount, token and refund address are chosen: a dry quote, so nothing is created. */
const usePreview = (token: string | undefined, assetId: string | undefined, micro: number, refundTo: string) => {
  const asked = { assetId: assetId ?? "", micro, refundTo: refundTo.trim() }
  const [settled, setSettled] = useState(asked)
  const key = JSON.stringify(asked)
  useEffect(() => {
    const t = setTimeout(() => setSettled(JSON.parse(key)), 400)
    return () => clearTimeout(t)
  }, [key])
  return useKept(
    useAtomValue(
      orIdle(
        !!token && !!settled.assetId && settled.micro >= 1_000_000 && !!settled.refundTo &&
          preview({ token, ...settled })
      )
    )
  )
}

function Preview({ q, stale, error }: { q: TopUpQuote | undefined; stale: boolean; error: unknown }) {
  if (error) return <p role="alert" className="text-sm font-medium text-bad">{errorMessage(error)}</p>
  if (!q) return <span className="skeleton-card h-[66px] rounded-2xl" />
  const chain = chainLabel(q.chain)
  return (
    <div
      className={`flex flex-col gap-1 rounded-2xl bg-soft px-4 py-3 transition-opacity ${stale ? "opacity-60" : ""}`}
      aria-live="polite"
    >
      <p className="flex items-center gap-2">
        <TokenMark symbol={q.symbol} chain={q.chain} size={22} />
        <span>
          You send <b>≈ {tokenAmount(q.amountInFormatted, q.symbol, "up")} {q.symbol}</b> on {chain}
        </span>
      </p>
      <p className="text-sm text-muted">
        ~{Math.max(1, Math.ceil(q.timeEstimateSeconds / 60))} min · {chain} fee{" "}
        {FEES[q.chain] ?? "set by your wallet"}, paid by you
      </p>
    </div>
  )
}

/** The step a Top-Up is on, from 1Click's status: 0 the transfer, 1 converting, 3 all done. */
const stepOf = (status: string) => status === "PROCESSING" ? 1 : status === "SUCCESS" ? 3 : 0

function Steps({ at, minutes }: { at: number; minutes: number }) {
  const steps = ["Transfer arrives", `Converted to USDC (~${minutes} min)`, "In your balance"]
  return (
    <ol className="flex flex-col gap-1.5" aria-label="Top-up progress">
      {steps.map((s, i) => (
        <li
          key={i}
          aria-current={i === at ? "step" : undefined}
          className={`flex items-center gap-2 ${i === at ? "font-semibold" : i > at ? "text-muted" : ""}`}
        >
          {i < at
            ? <CircleCheck size={18} className="shrink-0 text-good" aria-hidden="true" />
            : i === at
            ? <LoaderCircle size={18} className="shrink-0 animate-spin" aria-hidden="true" />
            : <Circle size={18} className="shrink-0" aria-hidden="true" />}
          {s}
        </li>
      ))}
    </ol>
  )
}

/**
 * A Top-Up from another chain through 1Click, once Add funds has the amount and the token: an address there for
 * refunds, a live price, then 1Click's deposit address. `onContinue` lets them go on without waiting: it lands by itself.
 */
export function TopUp({ asset, micro, onBack, onContinue }: {
  asset: TopUpAsset
  micro: number
  onBack: () => void
  onContinue?: (() => void) | undefined
}) {
  const { accountId, token } = useSession()
  // The refund address they last gave on this chain, until they type another.
  const [refundTo, setRefundTo] = useState(() => accountId ? refundAddress(accountId, asset.chain) : "")
  const preview = usePreview(token, asset.assetId, micro, refundTo)
  const [quote, setQuote] = useState<TopUpQuote>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const chain = chainLabel(asset.chain)

  if (!token || !accountId) return null
  if (quote) return <Quoted quote={quote} asset={asset} onBack={() => setQuote(undefined)} onContinue={onContinue} />

  const getAddress = async () => {
    setBusy(true)
    setError(undefined)
    try {
      const q = await api(
        (c) => c.topup.quote({ payload: { originAsset: asset.assetId, usdc: micro, refundTo: refundTo.trim() } }),
        token
      )
      setRefundAddress(accountId, asset.chain, refundTo.trim())
      setQuote(q)
      // Recorded on the server now: it shows under "Money on its way" even if this closes.
      void invalidate({ transfers: [] })
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-5">
      <Back onClick={onBack} />
      <div className="flex items-center gap-4">
        <TokenMark symbol={asset.symbol} chain={asset.chain} size={44} />
        <StepTitle
          sub={
            <>
              on {chain}, for <b>{usd(micro)}</b> USDC
            </>
          }
        >
          Pay with {asset.symbol}
        </StepTitle>
      </div>
      {cluster !== "mainnet" && (
        <p role="note" className="rounded-2xl bg-warn-soft p-3 text-sm text-warn">
          {cluster}: prices only, deposit addresses on mainnet.
        </p>
      )}
      <div className="flex flex-col gap-2">
        <label htmlFor="refund-to" className="font-semibold">Your address on {chain}, for refunds</label>
        <input
          id="refund-to"
          className="field font-mono text-sm"
          value={refundTo}
          onChange={(e) => setRefundTo(e.target.value)}
          placeholder={PLACEHOLDERS[asset.chain] ?? "Your address"}
          spellCheck={false}
          autoComplete="off"
          autoCapitalize="off"
        />
        <p className="text-sm text-muted">
          If the swap fails, money returns here, not to the sender. Use an address you control.
        </p>
      </div>
      {refundTo.trim() && (
        <Preview q={dataOf(preview.result)} stale={preview.result.waiting} error={failure(preview.result)} />
      )}
      <Button size="lg" loading={busy} disabled={busy || !refundTo.trim()} onClick={getAddress}>
        Get deposit address
      </Button>
      {error && <p role="alert" className="text-sm font-medium text-bad">{error}</p>}
    </div>
  )
}

/** The quote to pay: how much, where, until when, and where refunds go; then where it is. */
function Quoted(
  { quote, asset, onBack, onContinue }: {
    quote: TopUpQuote
    asset: TopUpAsset
    onBack: () => void
    onContinue?: (() => void) | undefined
  }
) {
  const { token } = useSession()
  const [status, setStatus] = useState("PENDING_DEPOSIT")
  const done = FINAL.has(status)

  // 1Click's status until it settles. The Wallet page keeps following it after this closes.
  useEffect(() => {
    if (done) return
    const t = setInterval(() => {
      api((c) => c.topup.status({ query: { depositAddress: quote.depositAddress } }), token).then(
        (s) => setStatus(s.status),
        () => {}
      )
    }, 5000)
    return () => clearInterval(t)
  }, [quote.depositAddress, token, done])

  const chain = chainLabel(quote.chain)
  const send = tokenAmount(quote.amountInFormatted, quote.symbol, "up")
  const min = minimumOf(quote, asset.decimals)
  const by = time(quote.deadline)
  return (
    <div className="flex flex-col gap-5">
      <Back onClick={onBack} />
      <div className="flex items-center gap-4">
        <TokenMark symbol={quote.symbol} chain={quote.chain} size={44} />
        <StepTitle
          sub={
            <>
              on <b>{chain}</b> before <b>{by}</b>, for about <b>{usd(quote.usdcOut)}</b>
            </>
          }
        >
          Send {send} {quote.symbol}
        </StepTitle>
      </div>
      <AddressBox
        address={quote.depositAddress}
        memo={quote.depositMemo}
        label={`QR code of 1Click's deposit address on ${chain}`}
      />
      <Button variant="light" size="sm" className="-mt-2 self-start" onClick={() => copy(send, "Amount")}>
        <Copy />Copy amount
      </Button>
      <div className="rounded-[1.5rem] border border-line p-4">
        {status === "REFUNDED" || status === "FAILED"
          ? <p className="font-medium text-warn">Didn't go through: refunded to your {chain} address.</p>
          : status === "INCOMPLETE_DEPOSIT"
          ? <p className="font-medium text-warn">Only part arrived. Send the rest before {by}, or it's refunded.</p>
          : <Steps at={stepOf(status)} minutes={Math.max(1, Math.ceil(quote.timeEstimateSeconds / 60))} />}
      </div>
      <ul className="flex list-disc flex-col gap-1 pl-5 text-sm text-ink-soft">
        <li>Only {quote.symbol} on {chain}. More is fine: all of it is swapped.</li>
        {min && <li>At least {tokenAmount(min, quote.symbol, "up")} {quote.symbol} by {by}, or it's refunded.</li>}
        <li>
          Refunds go to <span className="font-mono break-all">{quote.refundTo}</span>
        </li>
      </ul>
      {done
        ? <Button size="lg" onClick={onBack}>Top up again</Button>
        : onContinue && <Button variant="soft" size="lg" onClick={onContinue}>I've sent it</Button>}
    </div>
  )
}
