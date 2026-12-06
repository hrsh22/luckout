"use client"

import { AmountField } from "@/components/amount-field"
import { HelpLink } from "@/components/help-link"
import { chainIcon, chainLabel, sortAssets, TokenMark } from "@/components/token-picker"
import { AddressBox, Back, StepTitle, TopUp } from "@/components/top-up"
import { Button } from "@/components/ui/button"
import { Sheet } from "@/components/ui/sheet"
import { useWalletActions } from "@/lib/actions"
import { errorMessage, failure, invalidate } from "@/lib/api"
import { dollars, toMicro, usd, usdUp } from "@/lib/format"
import { modeName } from "@/lib/modes"
import { payWith, pendingMode, setPayWith, setPendingMode } from "@/lib/onboarding"
import { dataOf, useDepositAddress, useProgram, useTopUpAssets, useWithdrawalFee } from "@/lib/queries"
import { useSession } from "@/lib/session"
import {
  chainsOf,
  solanaPayUri,
  tapsFor,
  topUpMicro,
  topUpPicks,
  USDC_ON_SOLANA,
  type Way,
  waysToPay,
  withdrawProblem
} from "@/lib/top-up-quote"
import type { DepositAddress } from "@luckout/api"
import { Check, LoaderCircle, Wallet } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"

export { AmountField }

/** Add funds without leaving the page, as a sheet. `need` is what's missing for a card. */
export function AddFundsSheet(
  { open, onOpenChange, need }: { open: boolean; onOpenChange: (o: boolean) => void; need?: number }
) {
  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      title="Add funds"
      description={need ? `You need ${usdUp(need)} more for this card.` : undefined}
    >
      <AddFundsPanel key={need ?? 0} need={need} onContinue={() => onOpenChange(false)} />
    </Sheet>
  )
}

/** The Deposit Address, read again every 20 s on screen. Deposits land by themselves, so each read refreshes the balance too. */
function useDeposit() {
  const { token, refresh } = useSession()
  const deposit = useDepositAddress(token)
  const readAt = deposit._tag === "Success" ? deposit.timestamp : undefined
  useEffect(() => {
    if (readAt) refresh().catch(() => {})
  }, [readAt, refresh])
  return deposit
}

function Unread({ deposit }: { deposit: ReturnType<typeof useDepositAddress> }) {
  return deposit._tag === "Failure"
    ? (
      <div className="flex flex-col items-start gap-2">
        <p role="alert" className="text-sm font-medium text-bad">
          Couldn't read your Deposit Address. {errorMessage(failure(deposit))}
        </p>
        <Button
          variant="light"
          size="sm"
          loading={deposit.waiting}
          onClick={() => void invalidate({ depositAddress: [] })}
        >
          Try again
        </Button>
      </div>
    )
    : (
      // Add funds sits on a white card or sheet: the amount field, the ways to pay and the button, in outline.
      <div className="flex flex-col gap-5" aria-busy="true" aria-label="Loading">
        <span className="skeleton-card h-14 rounded-[1.25rem]" />
        <span className="skeleton-card h-[132px] rounded-[1.25rem]" />
        <span className="skeleton-card h-12 rounded-full" />
      </div>
    )
}

/**
 * Adding funds (ADR-0015), like a checkout: the one-time approval first; then how much and what with; then where to
 * send it. USDC or a swapped token goes to the Deposit Address, anything else through a 1Click Top-Up. Money arrives
 * by itself, so `onContinue` lets the customer go on without waiting; `onDone(true)` runs once their balance has grown,
 * and the panel then says how much landed.
 */
export function AddFundsPanel({ need, onDone, onContinue }: {
  need?: number | undefined
  onDone?: ((ok: boolean) => void) | undefined
  onContinue?: (() => void) | undefined
}) {
  const { accountId, account, token } = useSession()
  const deposit = useDeposit()
  const list = dataOf(useTopUpAssets(token))
  const ways = useMemo(() => waysToPay(sortAssets(list ?? [])), [list])
  const [amount, setAmount] = useState(() => dollars(topUpMicro(need)))
  const [wayId, setWayId] = useState(() => (accountId && payWith(accountId)) || USDC_ON_SOLANA.id)
  const way = ways.find((w) => w.id === wayId) ?? USDC_ON_SOLANA
  const [paying, setPaying] = useState(false)
  const [arrived, setArrived] = useState(0)

  // The balance when this opened; once it grows, the money has landed.
  const balance = account === undefined ? undefined : Number(account?.balance ?? 0)
  const start = useRef<number | undefined>(undefined)
  const done = useRef(onDone)
  done.current = onDone
  useEffect(() => {
    if (balance === undefined) return
    if (start.current === undefined) start.current = balance
    else if (balance > start.current) {
      setArrived((a) => a + balance - (start.current ?? balance))
      start.current = balance
      done.current?.(true)
    }
  }, [balance])

  if (!accountId) return null
  const d = dataOf(deposit)
  // No account yet means no approval yet (the approval opens it): set-up shows at once, without waiting for the
  // address to read, and says what's waiting there once it has.
  if (account === null && !d?.approved) return <SetUp d={d} />
  if (!d) return <Unread deposit={deposit} />
  if (!d.approved) return <SetUp d={d} />
  if (arrived) {
    return <Arrived micro={arrived} d={d} onDone={onContinue} onMore={() => (setArrived(0), setPaying(false))} />
  }

  const micro = toMicro(amount)
  if (paying) {
    const back = () => setPaying(false)
    return way.asset && !way.asset.swap
      ? <TopUp asset={way.asset} micro={micro} onBack={back} onContinue={onContinue} />
      : <SendOnSolana d={d} way={way} micro={micro} onBack={back} onContinue={onContinue} />
  }

  return (
    <div className="flex flex-col gap-6">
      <AmountField label="USDC to add" value={amount} onChange={setAmount} picks={topUpPicks(need)} />
      <div className="flex flex-col gap-3">
        <span id="pay-with" className="font-semibold">Pay with</span>
        <Ways ways={ways} loading={!list} value={way.id} onChange={setWayId} />
      </div>
      <Button
        size="lg"
        disabled={!(micro >= 1_000_000)}
        onClick={() => (setPayWith(accountId, way.id), setPaying(true))}
      >
        {micro > 0 && !(micro >= 1_000_000) ? "At least $1" : `Continue with ${way.symbol} on ${chainLabel(way.chain)}`}
      </Button>
      <p className="-mt-2 text-sm text-muted">
        <HelpLink href="/docs/add-funds">All ways to add funds</HelpLink>
      </p>
    </div>
  )
}

const SHOWN = 6
const POPULAR = "popular"

/**
 * The ways to pay as tiles, filtered by chain: the common six first, or every token on one chain. The chosen one
 * always shows; picking a chain picks its first token, so the button below says what's chosen.
 */
function Ways(
  { ways, loading, value, onChange }: {
    ways: ReadonlyArray<Way>
    loading: boolean
    value: string
    onChange: (id: string) => void
  }
) {
  const [filter, setFilter] = useState(POPULAR)
  const chosen = ways.find((w) => w.id === value)
  const shown = filter === POPULAR
    ? ways.filter((w, i) => i < SHOWN || w.id === value)
    : ways.filter((w) => w.chain === filter)
  const pick = (chain: string) => {
    setFilter(chain)
    const first = ways.find((w) => w.chain === chain)
    if (chain !== POPULAR && chosen?.chain !== chain && first) onChange(first.id)
  }
  const chip =
    "inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full bg-soft px-3.5 text-sm font-semibold transition-colors hover:bg-[#ebe9f3] aria-pressed:bg-ink aria-pressed:text-white"
  return (
    <>
      {/* Swiped sideways on a phone; wrapped on wider screens, where a mouse can't easily scroll sideways. */}
      <div
        role="group"
        aria-label="Filter by chain"
        className="flex gap-2 overflow-x-auto pb-1 [scrollbar-width:none] sm:flex-wrap sm:overflow-visible [&::-webkit-scrollbar]:hidden"
      >
        <button type="button" aria-pressed={filter === POPULAR} onClick={() => pick(POPULAR)} className={chip}>
          Popular
        </button>
        {!loading && chainsOf(ways).map((c) => {
          const icon = chainIcon(c)
          return (
            <button key={c} type="button" aria-pressed={filter === c} onClick={() => pick(c)} className={chip}>
              {icon && <img src={icon} alt="" width={16} height={16} className="rounded-full bg-white" />}
              {chainLabel(c)}
            </button>
          )
        })}
      </div>
      <div role="radiogroup" aria-labelledby="pay-with" className="grid min-h-[196px] grid-cols-2 content-start gap-2">
        {shown.map((w) => {
          const on = w.id === value
          return (
            <button
              key={w.id}
              type="button"
              role="radio"
              aria-checked={on}
              onClick={() => onChange(w.id)}
              className="flex min-w-0 items-center gap-3 rounded-[1.25rem] bg-soft p-3 text-left ring-ink transition-[background-color,box-shadow] hover:bg-[#ebe9f3] aria-checked:bg-white aria-checked:ring-2"
            >
              <TokenMark symbol={w.symbol} chain={w.chain} size={32} />
              <span className="flex min-w-0 flex-col leading-tight">
                <span className="flex items-center gap-1.5 font-semibold">
                  {w.symbol}
                  {!w.asset && (
                    <span className="rounded-full bg-good-soft px-1.5 py-px text-[11px] font-bold text-good">Free</span>
                  )}
                </span>
                <span className="truncate text-[13px] text-muted">
                  {chainLabel(w.chain)}
                  {w.asset?.swap ? " · swap" : ""}
                </span>
              </span>
            </button>
          )
        })}
        {loading &&
          Array.from({ length: SHOWN - 1 }, (_, i) => (
            <span key={i} className="skeleton-card h-[60px] rounded-[1.25rem]" />
          ))}
      </div>
    </>
  )
}

/** USDC, or a token swapped once it lands, sent to the Deposit Address: the address, a QR for phones, and what's arrived. */
function SendOnSolana({ d, way, micro, onBack, onContinue }: {
  d: DepositAddress
  way: Way
  micro: number
  onBack: () => void
  onContinue?: (() => void) | undefined
}) {
  const usdcMint = dataOf(useProgram())?.usdcMint
  const mint = way.asset ? way.asset.contract : usdcMint
  // USDC's amount goes in the QR; a swapped token's worth moves with its price, so its wallet asks.
  const qr = mint ? solanaPayUri(d.address, mint, way.asset ? undefined : dollars(micro)) : d.address
  return (
    <div className="flex flex-col gap-5">
      <Back onClick={onBack} />
      <div className="flex items-center gap-4">
        <TokenMark symbol={way.symbol} chain="sol" size={44} />
        <StepTitle
          sub={way.asset
            ? (
              <>
                About {usd(micro)} worth, on <b>Solana</b>. Swap it here once it lands.
              </>
            )
            : (
              <>
                On <b>Solana</b>. Any amount from 1 USDC works.
              </>
            )}
        >
          {way.asset ? `Send ${way.symbol}` : `Send ${dollars(micro)} USDC`}
        </StepTitle>
      </div>
      <AddressBox address={d.address} qr={qr} label="QR code of your Deposit Address" />
      <p className="rounded-2xl bg-sky-soft px-4 py-3 text-[15px]">
        From an exchange, choose the <b>Solana</b> network when you withdraw.
      </p>
      <Incoming d={d} watching />
      {onContinue && <Button variant="soft" size="lg" onClick={onContinue}>I've sent it</Button>}
    </div>
  )
}

/** What's arrived at the Deposit Address: USDC on its way in, and a Swap to USDC for each swapped token there. */
function Incoming({ d, watching = false }: { d: DepositAddress; watching?: boolean }) {
  const { token } = useSession()
  const actions = useWalletActions()
  const assets = dataOf(useTopUpAssets(token)) ?? []
  const [busy, setBusy] = useState<string>()
  const taps = tapsFor(d.held, assets)
  const swap = async (t: (typeof taps)[number]) => {
    setBusy(t.held.assetId)
    await actions.swap(t.held)
    await invalidate({ depositAddress: [] })
    setBusy(undefined)
  }
  const strip = "flex items-center gap-3 rounded-2xl px-4 py-3 text-[15px]"
  return (
    <>
      {d.waiting >= 1_000_000
        ? (
          <p className={`${strip} bg-good-soft font-medium text-good`} aria-live="polite">
            <LoaderCircle size={18} className="shrink-0 animate-spin" aria-hidden="true" />
            {usd(d.waiting)} USDC arrived. Moving it into your balance…
          </p>
        )
        : d.waiting > 0
        ? (
          <p className={`${strip} bg-soft`} aria-live="polite">
            {usd(d.waiting)} USDC is here, under the 1 USDC minimum. It moves in once more arrives.
          </p>
        )
        : watching && (
          <p className={`${strip} bg-lilac-soft`} aria-live="polite">
            <span className="relative flex size-2.5 shrink-0" aria-hidden="true">
              <span className="absolute inline-flex size-full animate-ping rounded-full bg-lilac opacity-70 motion-reduce:animate-none" />
              <span className="relative inline-flex size-2.5 rounded-full bg-lilac" />
            </span>
            Watching for it. It lands in your balance by itself.
          </p>
        )}
      {taps.map((t) => (
        <div
          key={t.held.assetId}
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-gold-soft p-4 text-gold-ink"
        >
          <p>
            <b>{t.amount} {t.held.symbol}</b>{" "}
            arrived{t.usd !== undefined ? `, about ${usd(Math.floor(t.usd * 1e6))}` : ""}.
            {!t.enough && <span className="block text-sm">Under the $1 minimum swap. Send a little more.</span>}
          </p>
          {t.enough && (
            <Button
              size="sm"
              variant="light"
              loading={busy === t.held.assetId}
              disabled={!!busy}
              onClick={() => void swap(t)}
            >
              Swap to USDC
            </Button>
          )}
        </div>
      ))}
    </>
  )
}

/** The money landed: how much, any token still to swap, and on. */
function Arrived(
  { micro, d, onDone, onMore }: {
    micro: number
    d: DepositAddress
    onDone?: (() => void) | undefined
    onMore: () => void
  }
) {
  return (
    <div className="flex flex-col gap-5" aria-live="polite">
      <div className="flex flex-col items-center py-3 text-center">
        <span className="grid size-16 place-items-center rounded-full bg-good-soft text-good">
          <Check size={30} strokeWidth={3} aria-hidden="true" />
        </span>
        <StepTitle>
          <span className="mt-4 block text-5xl tracking-[-0.03em]">+{usd(micro)}</span>
        </StepTitle>
        <p className="mt-1 text-ink-soft">is in your balance</p>
      </div>
      <Incoming d={d} />
      {onDone && <Button size="lg" onClick={onDone}>Done</Button>}
      <Button variant="ghost" onClick={onMore}>Add more</Button>
    </div>
  )
}

/** The one-time approval that opens the Deposit Address, or approves it again after another app replaced it. */
function SetUp({ d }: { d: DepositAddress | undefined }) {
  const { accountId, account } = useSession()
  const actions = useWalletActions()
  const [busy, setBusy] = useState(false)
  // Once approved here, the new account reads a moment before the Deposit Address reads approved. Until it does (or
  // 30 s pass), keep the card they tapped, still working: it isn't "another app replaced it".
  const [settling, setSettling] = useState<{ readonly replaced: boolean }>()
  useEffect(() => {
    if (!settling) return
    const t = setTimeout(() => (setSettling(undefined), setBusy(false)), 30_000)
    return () => clearTimeout(t)
  }, [settling])
  if (!accountId) return null
  // A new customer's account opens on the mode they chose in Welcome (or in Settings).
  const mode = account?.default_mode ?? pendingMode(accountId) ?? "normal"
  const replaced = settling ? settling.replaced : !!account
  const approve = async () => {
    setBusy(true)
    const ok = await actions.approve(mode)
    if (ok) {
      setPendingMode(accountId, undefined)
      setSettling({ replaced })
    }
    await invalidate({ depositAddress: [] })
    if (!ok) setBusy(false)
  }
  const waiting = !!d && d.waiting > 0 && (
    <p className="text-[15px] font-medium">{usd(d.waiting)} USDC is waiting there. It moves in once you approve.</p>
  )

  if (replaced) {
    return (
      <div className="flex flex-col gap-4">
        <p>
          Another app replaced your Deposit Address's approval. Until you approve again, deposits wait there, still
          yours.
        </p>
        {waiting}
        <Button size="lg" className="self-start" loading={busy} onClick={() => void approve()}>Approve it again</Button>
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-4 rounded-[1.5rem] bg-lilac-soft p-5">
        <span className="grid size-12 place-items-center rounded-2xl bg-white">
          <Wallet size={22} aria-hidden="true" />
        </span>
        <div>
          <p className="font-display text-xl leading-tight font-extrabold">Open your Deposit Address</p>
          <p className="mt-1 text-ink-soft">
            Your own Solana address. What you send there lands in your balance by itself.
          </p>
        </div>
        <ul className="flex flex-col gap-2 text-[15px]">
          {["One tap, no fee", `Opens on ${modeName(mode)}, your default mode`, "Withdraw any time"].map((t) => (
            <li key={t} className="flex items-center gap-2">
              <Check size={16} strokeWidth={3} className="shrink-0 text-good" aria-hidden="true" />
              {t}
            </li>
          ))}
        </ul>
      </div>
      {waiting}
      <Button size="lg" loading={busy} onClick={() => void approve()}>Set up deposits</Button>
    </div>
  )
}

/**
 * The Deposit Address on the Wallet page, only when it needs the customer: approving again after another app replaced
 * the approval, or money that arrived there (USDC moving in, a token to swap). Add funds has the rest. While it's on
 * screen the address is read every 20 s, which keeps the balance fresh as deposits land.
 */
export function DepositNotices() {
  const { account, token } = useSession()
  const d = dataOf(useDeposit())
  const assets = dataOf(useTopUpAssets(token)) ?? []
  if (!d) return null
  if (!d.approved) {
    return account
      ? (
        <section className="card p-6">
          <SetUp d={d} />
        </section>
      )
      : null
  }
  if (d.waiting === 0 && tapsFor(d.held, assets).length === 0) return null
  return (
    <section className="card flex flex-col gap-3 p-6">
      <h2 className="font-display text-2xl font-extrabold tracking-[-0.02em]">At your Deposit Address</h2>
      <Incoming d={d} />
    </section>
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
    ? withdrawProblem(address, accountId) ??
      (feeRead._tag === "Failure" && fee === undefined ? errorMessage(failure(feeRead)) : undefined)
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
          picks={[{ label: "Half", micro: Math.floor(balance / 2) }, { label: `All ${usd(balance)}`, micro: balance }]
            .filter((p) => p.micro > 0)}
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
                This wallet has never held USDC: check the address. Opening its USDC account costs{" "}
                <b>{usd(fee)}</b>, taken from this withdrawal{micro > fee
                  ? <>, so {usd(micro - fee)} arrives.</>
                  : ". Withdraw more than that."}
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
