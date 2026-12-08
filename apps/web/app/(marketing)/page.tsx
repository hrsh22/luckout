import { HeroArt } from "@/components/hero-art"
import { ModeOdds } from "@/components/odds-grid"
import { buttonVariants } from "@/components/ui/button"
import { cluster } from "@/lib/chain"
import { BITREFILL_NOTE } from "@/lib/docs"
import { EXAMPLE_DRAW_HREF, siteUrl } from "@/lib/site"
import { Lock, Repeat2, ShieldCheck, SlidersHorizontal } from "lucide-react"
import type { Metadata } from "next"
import Link from "next/link"

export const metadata: Metadata = { alternates: { canonical: "/" } }

// Google names results after this, on the home page only. Without it a search shows "luckout.wtf" above each result.
const WEBSITE = {
  "@context": "https://schema.org",
  "@type": "WebSite",
  name: "Luckout",
  alternateName: "luckout.wtf",
  url: `${siteUrl}/`
}

const STEPS = [
  { title: "Add USDC", body: "From any wallet or exchange. Withdraw anytime.", bg: "#E2F4FF" },
  { title: "Pick a card and a mode", body: "Pay the price, or a little more for a shot at cashback.", bg: "#EEE8FF" },
  {
    title: "Get the code, then the Draw",
    body: "Code in about a minute. Cashback lands in your balance.",
    bg: "#FFF3CF"
  }
]

// Each answer ends in a link to the docs page with the rest (`more`). Only what the page above doesn't already say.
const FAQ = [
  {
    q: "Do I need a wallet?",
    a: "No. Sign in with email, Google, Telegram or Phantom and you get one.",
    more: "/docs/sign-in"
  },
  {
    q: "Which cards can I buy?",
    a: "Thousands of brands, from $0.50. Most work only in their country, so pick yours in the shop.",
    more: "/docs/buy"
  },
  {
    q: "Where is my money?",
    a: "In the Luckout program on Solana, credited to your account. Only you can withdraw it.",
    more: "/docs/balance"
  },
  {
    q: "Are there fees?",
    a: "No Luckout fees, and we pay the network fees. Sending from another chain costs your sending fee and a small swap spread.",
    more: "/docs/add-funds"
  },
  {
    q: "What if a purchase is stuck?",
    a: "Not delivered or refunded in 24 hours? Reclaim it, in full.",
    more: "/docs/refunds#reclaim"
  },
  { q: "Is Luckout part of Bitrefill?", a: `No. ${BITREFILL_NOTE}`, more: "/docs#where-the-cards-come-from" }
]

export default function Home() {
  return (
    <main id="main" className="relative">
      {/* Data, not a script: the browser never runs it, so it needs no nonce. */}
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(WEBSITE) }} />
      <div className="blob top-10 right-[8%] size-[420px] bg-[#FFE1A6] opacity-70" aria-hidden="true" />
      <div className="blob top-80 -right-32 size-[420px] bg-[#CDBEFF] opacity-80" aria-hidden="true" />
      <div className="blob top-[520px] -left-32 size-[420px] bg-[#C9E8FF] opacity-80" aria-hidden="true" />

      <section className="relative mx-auto grid max-w-[1240px] items-center gap-12 px-6 pt-14 pb-8 sm:px-10 lg:grid-cols-[1.05fr_1fr] lg:pt-20">
        <div>
          <h1 className="font-display text-[56px] leading-[0.93] font-extrabold tracking-[-0.03em] sm:text-[80px] lg:text-[88px]">
            Checkout, but lucky.
          </h1>
          <p className="mt-7 max-w-[44ch] text-lg text-ink-soft">
            Gift cards from thousands of brands, paid in USDC. Add a little for a shot at cashback. You always get the
            card.
          </p>
          <div className="mt-9 flex flex-wrap gap-3">
            <Link href="/shop" className={buttonVariants({ size: "lg" })}>Open the shop</Link>
          </div>
          {/* Which chain is ours to care about, not the buyer's: said only where it's a warning. */}
          {cluster !== "mainnet" && (
            <p className="mt-6 flex items-center gap-2 text-sm text-muted">
              <span className="size-2 rounded-full bg-warn" />
              Test cards only, on Solana {cluster}
            </p>
          )}
        </div>
        <HeroArt />
      </section>

      <section id="how" className="relative mx-auto max-w-[1240px] scroll-mt-28 px-6 pt-24 sm:px-10">
        <h2 className="font-display text-5xl font-extrabold tracking-[-0.03em] sm:text-[56px]">How it works</h2>
        <ol className="mt-8 grid gap-4 md:grid-cols-3">
          {STEPS.map((s, i) => (
            <li
              key={s.title}
              className="relative flex min-h-[280px] flex-col overflow-hidden rounded-[2.1rem] p-7"
              style={{ background: s.bg }}
            >
              <span className="font-display text-[84px] leading-[0.9] font-extrabold text-ink/15" aria-hidden="true">
                {i + 1}
              </span>
              <h3 className="font-display mt-2 text-[26px] font-extrabold tracking-tight">{s.title}</h3>
              <p className="mt-1 text-ink-soft">{s.body}</p>
            </li>
          ))}
        </ol>
      </section>

      <section id="modes" className="relative mx-auto max-w-[1240px] scroll-mt-28 px-6 pt-24 sm:px-10">
        <h2 className="font-display text-5xl font-extrabold tracking-[-0.03em] sm:text-[56px]">Four ways to pay</h2>
        <p className="mt-3 max-w-[60ch] text-lg text-ink-soft">
          A $20 card in each mode. Tap one to see what 100 buyers paid.
        </p>
        <div className="mt-8">
          <ModeOdds />
        </div>
      </section>

      <section className="relative mx-auto max-w-[1240px] px-6 pt-24 sm:px-10">
        <div className="relative overflow-hidden rounded-[2.75rem] bg-ink px-8 py-14 text-white sm:px-14">
          <div className="blob -top-20 -right-16 size-80 bg-lilac opacity-50" aria-hidden="true" />
          <div className="blob right-56 -bottom-36 size-72 bg-gold opacity-35" aria-hidden="true" />
          <div className="relative grid gap-12 lg:grid-cols-[1fr_1.2fr]">
            <div>
              <h2 className="font-display text-5xl leading-none font-extrabold tracking-[-0.03em] sm:text-[56px]">
                Built to be checked, not trusted.
              </h2>
              <p className="mt-4 max-w-[44ch] text-lg text-white/70">What lucky buyers pay, on average.</p>
              <p className="font-display mt-8 text-7xl font-extrabold text-gold">105.6%</p>
              <p className="text-white/70">of the price, in every lucky mode. That 5.6% is our only revenue.</p>
              <Link href="/docs/fairness" className={`${buttonVariants({ variant: "light" })} mt-6`}>
                How it stays fair
              </Link>
            </div>
            <ul className="grid gap-4 sm:grid-cols-2">
              <Point icon={ShieldCheck} title="Every Draw is public">
                Recompute any Draw in your browser.
                {EXAMPLE_DRAW_HREF && (
                  <>
                    {" "}
                    <Link href={EXAMPLE_DRAW_HREF} className="font-semibold text-gold underline underline-offset-4">
                      See one
                    </Link>
                  </>
                )}
              </Point>
              <Point icon={Repeat2} title="Nobody can retry a Draw">
                Randomness comes after delivery, and the result is final, even for us.
              </Point>
              <Point icon={Lock} title="Cashback is covered first">
                Each lucky buy locks its biggest possible cashback up front.
              </Point>
              <Point icon={SlidersHorizontal} title="Limits you set">
                Every purchase stays within your limits, the bot's too.
              </Point>
            </ul>
          </div>
        </div>
      </section>

      <section className="relative mx-auto grid max-w-[1240px] items-center gap-12 px-6 pt-24 sm:px-10 lg:grid-cols-2">
        <div>
          <h2 className="font-display text-5xl font-extrabold tracking-[-0.03em] sm:text-[56px]">
            Or just ask in Telegram.
          </h2>
          <p className="mt-4 max-w-[46ch] text-lg text-ink-soft">
            The bot finds and quotes cards. Nothing is bought until you tap Buy.
          </p>
          <Link href="/settings#telegram" className={`${buttonVariants({ variant: "light", size: "lg" })} mt-7`}>
            Connect Telegram
          </Link>
        </div>
        <div
          className="flex flex-col gap-3 rounded-[2.25rem] bg-sky-soft p-6 text-[15px] sm:p-8"
          aria-label="Example chat with the Luckout bot"
        >
          <p className="self-end rounded-3xl rounded-br-md bg-ink px-4 py-2.5 text-white">A $10 Steam card, Classic</p>
          <div className="flex max-w-[88%] flex-col gap-3 rounded-3xl rounded-bl-md bg-white px-4 py-3 shadow-card">
            <p>Steam $10 on Classic: $12.00 now, 40% chance of cashback, up to all of it.</p>
            <div className="grid grid-cols-2 gap-2 text-sm font-semibold">
              <span className="rounded-full bg-soft px-3 py-2 text-center">Buy for $12.00</span>
              <span className="rounded-full bg-soft px-3 py-2 text-center">Cancel</span>
            </div>
          </div>
          <div className="flex max-w-[88%] items-center gap-3 rounded-3xl rounded-bl-md bg-gold px-4 py-3 font-semibold text-gold-ink">
            $2.40 cashback! You paid $9.60, $0.40 less than the price.
          </div>
        </div>
      </section>

      <section className="relative mx-auto w-full max-w-[860px] px-6 pt-24 sm:px-10">
        <h2 className="font-display text-5xl font-extrabold tracking-[-0.03em] sm:text-[56px]">Questions</h2>
        <div className="mt-8 flex flex-col gap-3">
          {FAQ.map((f) => (
            <details key={f.q} className="group card px-6">
              <summary className="flex cursor-pointer list-none items-center justify-between gap-4 py-5 text-lg font-semibold [&::-webkit-details-marker]:hidden">
                {f.q}
                <span
                  className="grid size-8 shrink-0 place-items-center rounded-full bg-soft text-xl leading-none transition-transform group-open:rotate-45"
                  aria-hidden="true"
                >
                  +
                </span>
              </summary>
              <p className="pb-6 text-ink-soft">
                {f.a}{" "}
                <Link
                  href={f.more}
                  className="font-semibold text-ink underline decoration-ink/25 underline-offset-4 hover:decoration-ink"
                >
                  More
                </Link>
              </p>
            </details>
          ))}
        </div>
      </section>

      <section className="relative mx-auto max-w-[1240px] px-6 pt-24 sm:px-10">
        <div
          className="relative overflow-hidden rounded-[2.75rem] px-8 py-14 sm:px-14"
          style={{ background: "linear-gradient(160deg,#FFE7A3,#FFC53D 60%,#FFB21F)" }}
        >
          <div className="blob -top-24 -right-10 size-80 bg-white opacity-50" aria-hidden="true" />
          <div className="relative text-gold-ink">
            <h2 className="max-w-[14em] font-display text-5xl leading-none font-extrabold tracking-[-0.03em] sm:text-[60px]">
              Your next card could be 100% off.
            </h2>
            <p className="mt-4 text-lg opacity-80">
              No wallet needed: sign in with email, Google or Telegram when you buy.
            </p>
            <Link href="/shop" className={`${buttonVariants({ size: "lg" })} mt-8`}>Open the shop</Link>
          </div>
        </div>
      </section>
    </main>
  )
}

function Point({ icon: Icon, title, children }: { icon: typeof Lock; title: string; children: React.ReactNode }) {
  return (
    <li className="rounded-[1.75rem] bg-white/8 p-6 ring-1 ring-white/10">
      <span className="mb-4 grid size-11 place-items-center rounded-2xl bg-white/10 text-gold">
        <Icon size={20} />
      </span>
      <h3 className="font-display text-xl font-extrabold">{title}</h3>
      <p className="mt-1 text-[15px] text-white/70">{children}</p>
    </li>
  )
}
