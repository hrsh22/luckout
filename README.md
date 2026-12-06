<div align="center">

<img src="apps/web/public/logo.png" width="72" alt="Luckout logo" />

# Luckout

**Checkout, but lucky.**

Buy the gift cards you already buy, paid in USDC on Solana.<br />
Pay the price, or add a little for a provably fair chance at cashback. Either way, the card is yours.

**[Open the app](https://www.luckout.wtf)** · [Docs](https://www.luckout.wtf/docs) · [Is it fair?](https://www.luckout.wtf/fair) · [Telegram bot](https://t.me/luckoutbot)

[![CI](https://github.com/hrsh22/luckout/actions/workflows/ci.yml/badge.svg)](https://github.com/hrsh22/luckout/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/hrsh22/luckout)](https://github.com/hrsh22/luckout/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

</div>

## How it works

- **Real gift cards** from Bitrefill: Amazon, Steam, Swiggy and thousands more. Luckout isn't affiliated with Bitrefill.
- **Pay the price, or play for cashback.** Add 10%, 20% or 50% up front, and a Draw gives back nothing, part of the price or all of it. Every mode averages 5.6% over the price, which is our only revenue ([modes](https://www.luckout.wtf/docs/modes)).
- **Sign in with Privy** by email or with a Solana wallet. Your account is your own Privy wallet, and its address is your Deposit Address.
- **Add funds** as USDC on Solana; USDT and ORE through a Jupiter swap you sign; or from other chains through NEAR Intents 1Click ([add funds](https://www.luckout.wtf/docs/add-funds)). Our fee payer pays the Solana fees.
- **The program holds the money.** Balances, Spending Limits, the Cashback Reserve and every Draw live in our Solana program (`programs/luckout`). A verifier outside our server co-signs every payment that repays our Pay Wallet, after checking Bitrefill and the chain itself (ADR-0018).
- **Don't trust us, check.** Each Draw uses MagicBlock's VRF (ADR-0017), and its Draw Proof page recomputes the Cashback in your browser. `/fair` shows the live average against the promised 105.6%.
- **Or just ask.** The Telegram agent finds and prepares cards; you confirm each with a tap. Its model runs in a TEE on NEAR AI Cloud that we verify, and every reply must carry the enclave's signature.

## Repository

```text
apps/web        Next.js web app on Vercel: landing page, shop, wallet, Draw Proof, /fair, /docs, admin
apps/server     Effect server on our VM: HTTP API, purchases and their reconciler, deposits, Top-Ups and swaps,
                Telegram agent, read-only MCP server for other agents
apps/verifier   Cloudflare Worker that co-signs settlements and advances (ADR-0018)
packages/api    the shared HttpApi definition and schemas
programs/       the Solana program (Anchor), its LiteSVM tests and the IDL
deploy/         VM setup, pm2 config, deploy script and runbook
```

## Run it locally

Needs Node 24+ and pnpm (`corepack enable`).

```sh
pnpm install
cp .env.example .env   # optional: without keys, the server runs on devnet with PGlite (no database to install)
pnpm dev               # web on :3000, server on :8787
```

The tests run the real program on LiteSVM, so build it first, with Agave 4.4.1 (see `.github/workflows/ci.yml`):

```sh
cd programs && cargo build-sbf --manifest-path luckout/Cargo.toml && ./fixtures.sh && cargo test && cd ..
pnpm typecheck && pnpm test   # nothing here calls Bitrefill or 1Click
pnpm fmt                      # dprint, and rustfmt for the program; CI fails on unformatted code
```

Deploying: [`deploy/README.md`](deploy/README.md). When something breaks: [`deploy/RUNBOOK.md`](deploy/RUNBOOK.md).

## License

MIT. See [LICENSE](LICENSE).
