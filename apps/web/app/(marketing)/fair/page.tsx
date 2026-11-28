import { DailyReset } from "@/components/local-time"
import { api } from "@/lib/api"
import { explorerAccount, liveAverage, programInfo } from "@/lib/chain"
import { usd, usdDown } from "@/lib/format"
import { EXAMPLE_DRAW_HREF } from "@/lib/site"
import { ChevronDown } from "lucide-react"
import type { Metadata } from "next"
import Link from "next/link"

export const revalidate = 60
export const metadata: Metadata = {
  title: "Is it fair?",
  description: "What lucky buyers have actually paid, and the reserve behind every cashback, live from Solana."
}

export default async function Fair() {
  const [program, tee] = await Promise.all([
    programInfo("10 seconds").catch(() => undefined),
    api((c) => c.attestation(), undefined, "10 seconds").catch(() => undefined)
  ])
  const stats = program?.stats
  const reserve = program?.reserve
  const avg = stats && liveAverage(stats)

  return (
    <main id="main" className="relative mx-auto flex w-full max-w-[1000px] flex-col gap-10 px-6 pt-14 sm:px-10">
      <div className="blob top-0 -right-40 size-[380px] bg-[#CDBEFF] opacity-60" aria-hidden="true" />
      <div className="relative">
        <h1 className="font-display text-[56px] leading-[0.93] font-extrabold tracking-[-0.03em] sm:text-[80px]">Is it fair?</h1>
        <p className="mt-6 max-w-[56ch] text-lg text-ink-soft">Lucky modes average 105.6% of the price. That 5.6% is our only revenue.</p>
      </div>

      {!stats && <p role="alert" className="font-medium text-bad">Couldn't reach Solana just now. Reload in a moment.</p>}

      <section className="relative grid gap-4 sm:grid-cols-2">
        <div className="relative overflow-hidden rounded-[2.25rem] bg-ink p-8 text-white">
          <div className="blob -top-20 -right-10 size-64 bg-gold opacity-35" aria-hidden="true" />
          <h2 className="relative text-white/70">Live Average</h2>
          <p className="font-display relative mt-1 text-7xl font-extrabold text-gold">{avg === undefined ? "None yet" : `${avg.toFixed(1)}%`}</p>
          <p className="relative mt-2 text-white/70">of the price, over {stats?.luckySettled ?? 0} settled lucky buys</p>
        </div>
        <div className="card p-8">
          <h2 className="text-ink-soft">Promised</h2>
          <p className="font-display mt-1 text-7xl font-extrabold">105.6%</p>
          <p className="mt-2 text-ink-soft">in the long run, for every mode and every size</p>
        </div>
      </section>
      <p className="max-w-[64ch] text-ink-soft">
        A few Draws swing a lot; thousands settle near 105.6%.{" "}
        {EXAMPLE_DRAW_HREF && <><Link href={EXAMPLE_DRAW_HREF} className="font-semibold text-ink underline underline-offset-4">See a Draw Proof</Link>{" · "}</>}
        <Link href="/docs/fairness" className="font-semibold text-ink underline underline-offset-4">How it works</Link>
      </p>

      {reserve && (
        <section className="card flex flex-col gap-4 p-8">
          <h2 className="font-display text-3xl font-extrabold">The Cashback Reserve</h2>
          <div className="grid gap-4 sm:grid-cols-3">
            <Figure label="Free" value={usd(reserve.free)} />
            <Figure label="Locked in purchases" value={usd(reserve.locked)} />
            <Figure label="Max cashback per purchase" value={usdDown(reserve.maxCashback)} />
          </div>
          <p className="text-ink-soft">Every lucky buy locks its biggest possible cashback before it starts.</p>
        </section>
      )}

      <section className="flex flex-col gap-4">
        <h2 className="font-display text-3xl font-extrabold">What the program guarantees</h2>
        <ul className="grid gap-3 sm:grid-cols-2">
          {[
            "Game Versions never change, and each averages exactly 105.6%. Any cashback leaves you below the price.",
            "Randomness comes after delivery, with a proof checked on Solana. Nobody can retry a Draw, us included.",
            <>Your limits apply to every purchase. The daily one resets at <DailyReset />.</>,
            "A purchase we neither deliver nor cancel can be reclaimed in full after 24 hours."
          ].map((t, i) => <li key={i} className="card p-6 text-ink-soft">{t}</li>)}
        </ul>
        <p className="max-w-[64ch] text-ink-soft">
          Not provable on chain: delivery (Bitrefill isn't on Solana) and that we buy in your mode. Both stay within your limits. We can
          upgrade the program, publicly.
        </p>
      </section>

      {tee && (
        <section className="card flex flex-col gap-4 p-8">
          <h2 className="font-display text-3xl font-extrabold">The bot's AI runs in a verified enclave</h2>
          <p className="max-w-[64ch] text-ink-soft">
            <code className="font-mono text-sm text-ink">{tee.model}</code> on NEAR AI Cloud, checked hourly. Unsigned replies are never sent.
          </p>
          <div className="grid gap-4 sm:grid-cols-3">
            <Figure label="Latest check" value={tee.ok ? "Passed" : "Failed"} />
            <Figure label="Replies verified since restart" value={String(tee.replies.verified)} />
            <Figure label="Replies withheld" value={String(tee.replies.refused)} />
          </div>
          {/* Every check, the nonce and the keys, folded: the count says whether anything needs a look. */}
          <details className="group rounded-2xl bg-soft">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-3 p-4 font-semibold [&::-webkit-details-marker]:hidden">
              {tee.checks.filter((c) => c.ok).length} of {tee.checks.length} checks passed
              <ChevronDown size={18} className="shrink-0 text-muted transition-transform group-open:rotate-180" aria-hidden="true" />
            </summary>
            <div className="flex flex-col gap-3 px-4 pb-4">
              <ul className="grid gap-1 text-ink-soft">
                {tee.checks.map((c) => (
                  <li key={c.name}>
                    <span aria-hidden="true" className={c.ok ? "text-good" : "text-bad"}>{c.ok ? "✓" : "✗"}</span>{" "}
                    <span className="sr-only">{c.ok ? "Passed:" : "Failed:"}</span>
                    {c.name}
                  </li>
                ))}
              </ul>
              <p className="text-sm break-all text-muted">
                Checked {new Date(tee.checkedAt).toUTCString()} with nonce <code className="font-mono">{tee.nonce}</code>. Model signing key{" "}
                <code className="font-mono">{tee.modelKeys.join(", ")}</code>.{" "}
                <a href="https://docs.near.ai/cloud/verification" className="font-semibold text-ink underline underline-offset-4" target="_blank" rel="noreferrer">How NEAR AI attestation works</a>
              </p>
            </div>
          </details>
        </section>
      )}

      {program && (
        <a className="self-start text-sm font-medium break-all text-muted underline underline-offset-4 hover:text-ink" href={explorerAccount(program.programId)} target="_blank" rel="noreferrer">
          Program {program.programId} on Solana Explorer
        </a>
      )}
    </main>
  )
}

function Figure({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-[1.5rem] bg-soft p-5">
      <p className="text-sm text-muted">{label}</p>
      <p className="font-display mt-1 text-3xl font-extrabold">{value}</p>
    </div>
  )
}
