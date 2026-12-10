import { NodeHttpServer, NodeRuntime } from "@effect/platform-node"
import {
  type AdminInvalid,
  Api,
  BitrefillUnavailable,
  CatalogPage,
  ChainUnavailable,
  CurrentAccount,
  DepositAddress,
  DrawProof,
  HeldToken,
  NotFound,
  PopularCards,
  PreparedTransaction,
  ProgramInfo,
  PurchaseInvalid,
  Submitted,
  Voucher,
  WithdrawApproval
} from "@luckout/api"
import { Admin } from "./Admin.ts"
import { OneClick } from "./OneClick.ts"
import { Config, Effect, Layer } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { SqlClient } from "effect/sql"
import { createServer } from "node:http"
import { Alerts } from "./Alerts.ts"
import { ChatRecord } from "./ChatRecord.ts"
import { Auth, AuthorizationLive, dropCookie, privyTokens, sessionToken, startSession } from "./Auth.ts"
import { Bitrefill, NO_SUCH_VOUCHER } from "./Bitrefill.ts"
import { Connect } from "./Connect.ts"
import { DbLive } from "./Db.ts"
import { CspReportsRoute } from "./CspReports.ts"
import { Deposits, DepositsWebhook, Watchlist } from "./Deposits.ts"
import { edge } from "./Edge.ts"
import { GuestClient, PriceClient } from "./GuestClient.ts"
import { Lookups } from "./Lookups.ts"
import { OrderLogins } from "./OrderLogins.ts"
import { McpRoute } from "./Mcp.ts"
import { checkBalances, Monitor } from "./Monitor.ts"
import { decodeEvents, type DrawEvent, isSignature, maxCashback, VRF_PROGRAM } from "./Program.ts"
import { isPurchaseId, Purchases } from "./Purchases.ts"
import { Chain, checkKeys, Cluster, Solana } from "./Solana.ts"
import { Sales } from "./Sales.ts"
import { Swap, swapAssetId } from "./Swap.ts"
import { Telegram } from "./Telegram.ts"
import { TopUp } from "./TopUp.ts"
import { Verifier } from "./Verifier.ts"

/** Chain trouble, said without its details (RPC URLs, upstream text), which stay in our logs. */
const chainUnavailable = (e: { readonly message: string }) =>
  Effect.logWarning(e.message).pipe(
    Effect.as(new ChainUnavailable({ message: "Solana isn't answering right now. Try again in a moment." }))
  )

/** The program's public state, from its Config (ADR-0015): what the landing page and the shop show. */
export const readProgram = Effect.gen(function*() {
  const solana = yield* Solana
  const c = yield* solana.recentConfig
  return new ProgramInfo({
    cluster: solana.cluster,
    programId: solana.program.id.toBase58(),
    usdcMint: c.usdc_mint.toBase58(),
    versions: c.versions.map((v) => ({
      name: v.name,
      premiumBps: v.premium_bps,
      outcomes: v.outcomes.map((o) => ({ finalBps: o.final_bps, chanceBps: o.chance_bps }))
    })),
    reserve: {
      free: Number(c.free_reserve),
      locked: Number(c.locked_reserve),
      maxCashback: Number(maxCashback(c)),
      cashbackCap: {
        fixed: c.cashback_cap.fixed === null ? null : Number(c.cashback_cap.fixed),
        reserveBps: c.cashback_cap.reserve_bps
      }
    },
    minLuckyCheckout: Number(c.min_lucky_checkout),
    stats: {
      luckySettled: Number(c.lucky_settled),
      luckyAmountTotal: Number(c.lucky_amount_total),
      luckyPaidTotal: Number(c.lucky_paid_total)
    }
  })
})

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex")
const succeeded = (logs: ReadonlyArray<string> | undefined, line: string) => logs?.includes(line) === true

/**
 * A Draw Proof (ADR-0005, ADR-0017): the Draws a `finish_draw` transaction recorded, each with its request to MagicBlock
 * (the account the answer was stored in, the VRF input our program kept, the transaction that asked) and MagicBlock's
 * answer (its transaction, where its VRF program checked the proof, with the output and proof it carried), and its Game
 * Version's table. Undefined for a transaction Solana hasn't got, a failed one, or one with no Draw.
 * ponytail: looks at a Randomness account's newest 10 transactions; one someone floods with others loses its links, not its value.
 */
export const readDrawProof = (signature: string) =>
  Effect.gen(function*() {
    const solana = yield* Solana
    const ran = yield* solana.landed(signature)
    // Only our program's own records count (Program.decodeEvents).
    const draws = ran && !ran.error
      ? decodeEvents(ran.logs, ran.inner).filter((e) => e.name === "Drawn").map((e) => e.data as unknown as DrawEvent)
      : []
    if (draws.length === 0) return undefined
    const { versions } = yield* solana.config
    const program = `Program ${solana.program.id.toBase58()} invoke [1]`
    const vrf = `Program ${VRF_PROGRAM.toBase58()} invoke [2]`
    // One request per settle, so a Checkout's Draws share one: each is read once.
    const requests = yield* Effect.forEach(
      new Map(draws.map((d) => [d.request.toBase58(), d])),
      ([address, d]) =>
        Effect.gen(function*() {
          const found = yield* solana.vrfAnswer(d.request, d.input)
          // Our settle or request_again, which asked MagicBlock for it and opened the account.
          let requestedBy: string | undefined
          for (const s of yield* solana.signatures(d.request, 10)) {
            const t = s === signature || s === found?.signature ? undefined : yield* solana.landed(s)
            const asked = t && !t.error && succeeded(t.logs, program) && succeeded(t.logs, vrf) &&
              decodeEvents(t.logs, t.inner).some((e) =>
                e.name === "DrawRequested" && Buffer.from(e.data.input as Uint8Array).equals(d.input)
              )
            if (asked) {
              requestedBy = s
              break
            }
          }
          return [address, {
            address,
            input: hex(d.input),
            ...(requestedBy ? { requestedBy } : {}),
            ...(found
              ? {
                answer: {
                  signature: found.signature,
                  oracle: found.answer.oracle.toBase58(),
                  input: hex(found.answer.input),
                  output: hex(found.answer.output),
                  proof: {
                    commitmentBase: hex(found.answer.proof.commitmentBase),
                    commitmentHash: hex(found.answer.proof.commitmentHash),
                    scalar: hex(found.answer.proof.scalar)
                  }
                }
              }
              : {})
          }] as const
        }),
      { concurrency: 2 }
    ).pipe(Effect.map((entries) => new Map(entries)))
    return new DrawProof({
      cluster: solana.cluster,
      programId: solana.program.id.toBase58(),
      signature,
      ...(ran?.time === undefined ? {} : { time: ran.time }),
      draws: draws.map((d) => {
        const v = versions[d.game_version]!
        return {
          checkout: d.checkout.toBase58(),
          customer: d.customer.toBase58(),
          card: d.card,
          round: d.round,
          seed: hex(d.seed),
          randomness: hex(d.randomness),
          random: hex(d.random),
          roll: d.roll,
          gameVersion: d.game_version,
          referencePrice: Number(d.reference_price),
          luckyAmount: Number(d.lucky_amount),
          maxPrice: Number(d.max_price),
          finalBps: d.final_bps,
          finalPrice: Number(d.final_price),
          cashback: Number(d.cashback),
          request: requests.get(d.request.toBase58())!,
          version: {
            name: v.name,
            premiumBps: v.premium_bps,
            outcomes: v.outcomes.map((o) => ({ finalBps: o.final_bps, chanceBps: o.chance_bps }))
          }
        }
      })
    })
  })

/** Landed proofs never change, so the newest are kept. ponytail: per process, in memory. */
const KEPT_PROOFS = 1_000

export const SystemHandlers = HttpApiBuilder.group(Api, "system", (handlers) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const sales = yield* Sales
    const telegram = yield* Telegram
    // Anyone may ask, so every visitor shares the Config read in the background (Solana.recentConfig).
    const solana = yield* Solana
    const program = readProgram.pipe(Effect.provideService(Solana, solana))
    const proofs = new Map<string, DrawProof>()
    const proof = (signature: string) =>
      Effect.gen(function*() {
        const kept = proofs.get(signature)
        if (kept) return kept
        const read = yield* readDrawProof(signature).pipe(Effect.provideService(Solana, solana))
        if (!read) return yield* new NotFound()
        proofs.set(signature, read)
        if (proofs.size > KEPT_PROOFS) proofs.delete(proofs.keys().next().value!)
        return read
      })
    return handlers.handleAll({
      health: () => sql`select 1`.pipe(Effect.orDie, Effect.asVoid),
      status: () => sales.status,
      program: () =>
        program.pipe(Effect.catchTag("SolanaUnavailable", (e) => Effect.flatMap(chainUnavailable(e), Effect.fail))),
      drawProof: ({ params, query }) =>
        Effect.gen(function*() {
          if (!isSignature(params.signature)) return yield* new NotFound()
          const all = yield* proof(params.signature)
          if (query.checkout === undefined && query.card === undefined) return all
          const draws = all.draws.filter((d) =>
            (query.checkout === undefined || d.checkout === query.checkout) &&
            (query.card === undefined || d.card === query.card)
          )
          return draws.length > 0 ? new DrawProof({ ...all, draws }) : yield* new NotFound()
        }).pipe(Effect.catchTag("SolanaUnavailable", (e) => Effect.flatMap(chainUnavailable(e), Effect.fail))),
      attestation: () => telegram.attestation
    })
  }))

/** Where Cloudflare says the visitor is ("XX" unknown, "T1" Tor). It only picks which cards to suggest. */
const visitorCountry = Effect.gen(function*() {
  const seen = (yield* HttpServerRequest.HttpServerRequest).headers["cf-ipcountry"]?.toUpperCase()
  return seen && /^[A-Z]{2}$/.test(seen) && seen !== "XX" && seen !== "T1" ? seen : undefined
})

export const CatalogHandlers = HttpApiBuilder.group(Api, "catalog", (handlers) =>
  Effect.gen(function*() {
    const bitrefill = yield* Bitrefill
    const purchases = yield* Purchases
    // Anyone can call these: a transport failure's details (URLs, upstream text) stay in our logs.
    const quiet = <A, E>(self: Effect.Effect<A, E>) =>
      self.pipe(Effect.mapError((e) => {
        if (!(e instanceof BitrefillUnavailable) || !e.message.startsWith("Bitrefill request failed")) return e
        console.warn(e.message)
        return new BitrefillUnavailable({ message: "Bitrefill isn't answering right now. Try again in a moment." }) as E
      }))
    return handlers.handleAll({
      search: ({ query }) => quiet(bitrefill.search(query.q)),
      browse: ({ query: { near, ...query } }) =>
        Effect.gen(function*() {
          const country = query.country ?? (near ? yield* visitorCountry : undefined)
          const page = yield* quiet(bitrefill.browse({ ...query, ...(country ? { country } : {}) }))
          return country ? new CatalogPage({ ...page, country }) : page
        }),
      popular: ({ query }) =>
        Effect.gen(function*() {
          const country = query.country ?? (yield* visitorCountry)
          const items = yield* bitrefill.popular(country, query.category)
          return new PopularCards({ ...(country ? { country } : {}), items })
        }),
      voucher: ({ params }) =>
        quiet(
          Effect.zipWith(
            bitrefill.voucher(params.id, { page: true }),
            purchases.useBy(params.id),
            (v, useBy) => useBy ? new Voucher({ ...v, useBy }) : v
          )
        ).pipe(
          Effect.mapError((e) => e.message === NO_SUCH_VOUCHER ? new NotFound() : e)
        ),
      quote: ({ query }) => quiet(purchases.quote(query.voucherId, query.value, query.game)),
      quoteCart: ({ payload }) => quiet(purchases.quoteCart(payload.items))
    })
  }))

const AuthHandlers = HttpApiBuilder.group(Api, "auth", (handlers) =>
  Effect.gen(function*() {
    const auth = yield* Auth
    const purchases = yield* Purchases
    return handlers.handleAll({
      // The token goes only into the HttpOnly session cookie; the answer says who signed in and until when. The login
      // email becomes the Checkout Email if the customer has none yet (ADR-0015); they can change it in Settings.
      privy: ({ payload }) =>
        startSession(Effect.tap(Effect.flatMap(privyTokens(payload), auth.privy), (s) =>
          s.linked.email
            ? Effect.flatMap(
              purchases.checkoutEmail(s.accountId),
              (c) =>
                c.email ? Effect.void : purchases.setCheckoutEmail(s.accountId, s.linked.email!).pipe(Effect.ignore)
            )
            : Effect.void))
    })
  }))

// Deposits (ADR-0015): the customer's Deposit Address, their one-time approval, and any transaction they sign that we
// pay for, co-signed only if it's the one we prepared.
const DepositsHandlers = HttpApiBuilder.group(Api, "deposits", (handlers) =>
  Effect.gen(function*() {
    const deposits = yield* Deposits
    const solana = yield* Solana
    const swap = yield* Swap
    const invalid = (e: { readonly message: string }) => new PurchaseInvalid({ message: e.message })
    const prepared = <E extends { readonly message: string }>(
      f: (accountId: string) => Effect.Effect<{ transaction: string; token: string }, E>
    ) =>
      CurrentAccount.use((a) => f(a.accountId)).pipe(
        Effect.map((p) => new PreparedTransaction(p)),
        Effect.mapError(invalid)
      )
    return handlers.handleAll({
      account: () =>
        CurrentAccount.use((a) => deposits.account(a.accountId)).pipe(
          Effect.catchTag("SolanaUnavailable", (e) => Effect.flatMap(chainUnavailable(e), Effect.fail))
        ),
      address: () =>
        CurrentAccount.use((a) =>
          Effect.all([deposits.status(a.accountId), swap.held(a.accountId)], { concurrency: 2 })
        ).pipe(
          Effect.map(([d, held]) =>
            new DepositAddress({
              ...d,
              held: held.map((h) =>
                new HeldToken({
                  assetId: swapAssetId(h.token),
                  symbol: h.token.symbol,
                  amount: String(h.amount),
                  decimals: h.token.decimals
                })
              )
            })
          ),
          Effect.mapError(invalid)
        ),
      approval: ({ payload }) =>
        CurrentAccount.use((a) => deposits.approval(a.accountId, payload.mode)).pipe(
          Effect.map((p) => new PreparedTransaction(p)),
          Effect.mapError(invalid)
        ),
      submit: ({ payload }) =>
        CurrentAccount.use((a) =>
          solana.cosign(payload.transaction, payload.token, a.accountId).pipe(
            Effect.tap((o) => deposits.record(a.accountId, o))
          )
        ).pipe(
          Effect.tap(() => deposits.nudge),
          Effect.map((o) => new Submitted({ signature: o.signature })),
          Effect.mapError(invalid)
        ),
      withdrawalFee: ({ query }) =>
        CurrentAccount.use((a) => deposits.withdrawalFee(a.accountId, query.to)).pipe(
          Effect.map((fee) => ({ fee })),
          Effect.mapError(invalid)
        ),
      withdrawal: ({ payload }) =>
        prepared((a) => deposits.withdrawal(a, payload.amount, payload.to, payload.fee ?? 0)),
      limits: ({ payload }) => prepared((a) => deposits.limits(a, BigInt(payload.perPurchase), BigInt(payload.daily))),
      defaultMode: ({ payload }) => prepared((a) => deposits.defaultMode(a, payload.mode)),
      reclaim: ({ payload }) => prepared((a) => deposits.reclaim(a, payload.purchaseId))
    })
  }))

const SessionHandlers = HttpApiBuilder.group(Api, "session", (handlers) =>
  Effect.gen(function*() {
    const auth = yield* Auth
    return handlers.handleAll({
      // The session to end is the one this request came with; this browser drops its cookie either way.
      signOut: () => Effect.flatMap(sessionToken, auth.signOut).pipe(Effect.andThen(dropCookie)),
      signOutEverywhere: () =>
        CurrentAccount.use((a) => auth.signOutEverywhere(a.accountId)).pipe(Effect.andThen(dropCookie))
    })
  }))

const PurchaseHandlers = HttpApiBuilder.group(Api, "purchases", (handlers) =>
  Effect.gen(function*() {
    const purchases = yield* Purchases
    const connect = yield* Connect
    return handlers.handleAll({
      create: ({ payload }) => CurrentAccount.use((a) => purchases.create(a.accountId, payload)),
      createCart: ({ payload }) => CurrentAccount.use((a) => purchases.createCart(a.accountId, payload.items)),
      list: ({ query }) => CurrentAccount.use((a) => purchases.list(a.accountId, { before: query.before })),
      activity: ({ query }) => CurrentAccount.use((a) => purchases.activity(a.accountId, { before: query.before })),
      activitySeen: ({ payload }) =>
        CurrentAccount.use((a) => purchases.activitySeen(a.accountId, payload.at, payload.part)),
      get: ({ params }) => CurrentAccount.use((a) => purchases.get(a.accountId, params.id)),
      cancel: ({ params }) => CurrentAccount.use((a) => purchases.cancel(a.accountId, params.id)),
      setUsed: ({ params, payload }) =>
        CurrentAccount.use((a) => purchases.setUsed(a.accountId, params.id, payload.used)),
      checkoutEmail: () => CurrentAccount.use((a) => purchases.checkoutEmail(a.accountId)),
      setCheckoutEmail: ({ payload }) =>
        CurrentAccount.use((a) => purchases.setCheckoutEmail(a.accountId, payload.email)),
      connectBitrefill: () => CurrentAccount.use((a) => Effect.map(connect.url(a.accountId), (url) => ({ url }))),
      finishBitrefill: ({ payload }) =>
        CurrentAccount.use((a) =>
          Effect.andThen(connect.finish(a.accountId, payload.code, payload.state), purchases.checkoutEmail(a.accountId))
        ),
      disconnectBitrefill: () =>
        CurrentAccount.use((a) => Effect.andThen(connect.disconnect(a.accountId), purchases.checkoutEmail(a.accountId)))
    })
  }))

const TelegramHandlers = HttpApiBuilder.group(Api, "telegram", (handlers) =>
  Effect.gen(function*() {
    const telegram = yield* Telegram
    return handlers.handleAll({
      status: () => CurrentAccount.use((a) => telegram.status(a.accountId)),
      unlink: () => CurrentAccount.use((a) => telegram.unlink(a.accountId))
    })
  }))

const TopUpHandlers = HttpApiBuilder.group(Api, "topup", (handlers) =>
  Effect.gen(function*() {
    const topup = yield* TopUp
    return handlers.handleAll({
      assets: () => topup.assets,
      quote: ({ payload }) =>
        CurrentAccount.use((a) =>
          topup.quote(a.accountId, payload.originAsset, payload.usdc, payload.refundTo, payload.dry ?? false)
        ),
      status: ({ query }) => CurrentAccount.use((a) => topup.status(a.accountId, query.depositAddress)),
      // The transaction it answers is signed in the app and sent to /transactions/submit, like any the customer signs.
      swap: ({ payload }) => CurrentAccount.use((a) => topup.swap(a.accountId, payload.assetId, payload.amount)),
      transfers: () => CurrentAccount.use((a) => topup.transfers(a.accountId)),
      sent: ({ payload }) => CurrentAccount.use((a) => topup.sent(a.accountId, payload.depositAddress, payload.txHash)),
      dismiss: ({ payload }) => CurrentAccount.use((a) => topup.dismiss(a.accountId, payload.depositAddress))
    })
  }))

// Admins only; to anyone else the endpoints answer NotFound, and /openapi.json leaves them out.
const AdminHandlers = HttpApiBuilder.group(Api, "admin", (handlers) =>
  Effect.gen(function*() {
    const admin = yield* Admin
    const purchases = yield* Purchases
    const lookups = yield* Lookups
    const orderLogins = yield* OrderLogins
    const record = yield* ChatRecord
    // Money moved in or out of our keys: their balances are read again at once, so a top-up's "topped up" (or a
    // withdrawal's drop under a line) comes in seconds rather than at the next minute's check.
    const balancesNow = Effect.forkDetach(
      checkBalances.pipe(
        Effect.catchCause((cause) => Effect.logError("balance check after a money move failed", cause)),
        Effect.provideService(SqlClient.SqlClient, yield* SqlClient.SqlClient),
        Effect.provideService(Solana, yield* Solana),
        Effect.provideService(Alerts, yield* Alerts)
      )
    )
    const signedInAdmin = Effect.gen(function*() {
      const { accountId } = yield* CurrentAccount
      if (!admin.isAdmin(accountId)) return yield* new NotFound()
      return accountId
    })
    return handlers.handleAll({
      me: () => Effect.asVoid(signedInAdmin),
      overview: () => Effect.andThen(signedInAdmin, admin.overview),
      // An id that isn't a UUID matches nothing (Postgres would refuse to compare it).
      purchases: ({ query }) =>
        Effect.andThen(
          signedInAdmin,
          query.id !== undefined && !isPurchaseId(query.id)
            ? Effect.succeed([])
            : admin.purchases(query.account, query.id)
        ),
      users: () => Effect.andThen(signedInAdmin, admin.users),
      chats: () => Effect.andThen(signedInAdmin, record.chats),
      chat: ({ params, query }) => Effect.andThen(signedInAdmin, record.chat(params.chatId, query.before)),
      proof: ({ params }) => Effect.andThen(signedInAdmin, record.proof(params.id)),
      sales: ({ payload }) => Effect.flatMap(signedInAdmin, (by) => admin.setSales(payload.open, by)),
      lookups: () => Effect.andThen(signedInAdmin, lookups.view),
      setLookups: ({ payload }) => Effect.flatMap(signedInAdmin, (by) => lookups.save(payload, by)),
      orderLogins: () => Effect.andThen(signedInAdmin, orderLogins.view),
      setOrderLogins: ({ payload }) => Effect.flatMap(signedInAdmin, (by) => orderLogins.save(payload, by)),
      retry: ({ params }) =>
        Effect.flatMap(
          signedInAdmin,
          (by): Effect.Effect<void, NotFound | PurchaseInvalid> =>
            isPurchaseId(params.id) ? admin.retry(params.id, by) : Effect.fail(new NotFound())
        ),
      buffer: ({ params }) => CurrentAccount.use((a) => admin.buffer(a.accountId, params.address)),
      claimed: ({ params, payload }) =>
        Effect.flatMap(
          signedInAdmin,
          (by): Effect.Effect<void, NotFound | AdminInvalid> =>
            isPurchaseId(params.id) ? admin.claimed(params.id, payload.tx, by) : Effect.fail(new NotFound())
        ),
      unclaimed: ({ params }) =>
        Effect.flatMap(
          signedInAdmin,
          (by): Effect.Effect<void, NotFound> =>
            isPurchaseId(params.id) ? admin.unclaimed(params.id, by) : Effect.fail(new NotFound())
        ),
      // Admin.ownerTransaction refuses non-admins itself.
      owner: ({ payload }) =>
        CurrentAccount.use((a) => admin.ownerTransaction(a.accountId, payload)).pipe(
          Effect.map((p) => new PreparedTransaction(p))
        ),
      ownerSend: ({ payload }) =>
        CurrentAccount.use((a) => admin.sendOwner(a.accountId, payload.transaction)).pipe(
          Effect.tap(() => balancesNow),
          Effect.map((s) => new Submitted(s))
        ),
      alertLine: ({ payload }) =>
        Effect.flatMap(signedInAdmin, (by) => admin.setAlertLine(by, payload.role, payload.below)),
      withdraw: ({ payload }) =>
        Effect.flatMap(
          signedInAdmin,
          (by) =>
            payload._tag === "feePayer"
              ? admin.withdrawFees(by, payload.lamports)
              : purchases.withdrawFloat(by, payload.amount)
        ).pipe(Effect.tap(() => balancesNow), Effect.map((s) => new Submitted(s))),
      withdrawRequest: ({ payload }) =>
        Effect.flatMap(signedInAdmin, (by) => admin.withdrawRequest(by, payload)).pipe(
          Effect.map((r) => new WithdrawApproval(r))
        ),
      // Only what the owner signed for moves, and only once (Admin.withdrawApproved).
      withdrawApproved: ({ payload }) =>
        Effect.flatMap(signedInAdmin, (by) =>
          admin.withdrawApproved(by, payload.id, payload.signature).pipe(
            Effect.flatMap((w) =>
              w._tag === "feePayer"
                ? admin.withdrawFees(by, w.lamports, w.to)
                : purchases.withdrawFloat(by, w.amount, w.to)
            )
          )).pipe(Effect.tap(() => balancesNow), Effect.map((s) => new Submitted(s)))
    })
  }))

const Services = Layer.mergeAll(Telegram.layer, Monitor, Admin.layer).pipe(
  // The bot makes 1Click Top-Ups as the app does.
  Layer.provideMerge(TopUp.layer),
  Layer.provideMerge(Layer.mergeAll(Auth.layer, Purchases.layer, Deposits.layer.pipe(Layer.provide(Watchlist.layer)))),
  // Swap builds on Solana (prepare, simulate), as Deposits does, which prices a new USDC account at Swap's SOL price.
  Layer.provideMerge(Layer.mergeAll(Sales.layer, Connect.layer, Swap.layer)),
  Layer.provideMerge(
    Layer.mergeAll(Bitrefill.layer, Solana.layer.pipe(Layer.provide(Chain.layer)), OneClick.layer, Verifier.layer)
  ),
  // Each visitor's price lookups on a login of their own, from the price client (Lookups.ts).
  Layer.provideMerge(Lookups.layer),
  // Each customer's guest orders and delivery checks on a login of their own, from the order client (OrderLogins.ts).
  Layer.provideMerge(OrderLogins.layer),
  // Bitrefill buys with the newest guest client, and Connect refreshes each Connection with its own. Visitors' price
  // logins come from a second client of their own.
  Layer.provideMerge(Layer.mergeAll(GuestClient.layer, PriceClient.layer)),
  Layer.provideMerge(Alerts.layer),
  // Every Telegram message both ways, and the Agent's completions with their proofs (ADR-0019).
  Layer.provideMerge(ChatRecord.layer),
  Layer.provideMerge(DbLive)
)

// On mainnet, refuse to start half-configured instead of falling back to testnet defaults,
// PGlite, or sessions that end on restart.
const MAINNET_REQUIRES = [
  "DATABASE_URL",
  "WEB_ORIGIN",
  "SESSION_SECRET",
  "REDEMPTION_KEY",
  // This deployment's program, a paid RPC, and our three keys (ADR-0015).
  "SOLANA_PROGRAM_ID",
  "SOLANA_RPC_URL",
  "SOLANA_OPERATOR_SECRET_KEY",
  "SOLANA_FEE_PAYER_SECRET_KEY",
  "SOLANA_PAY_WALLET_SECRET_KEY",
  // Sign-in (ADR-0015).
  "PRIVY_APP_ID",
  // The key only reads the catalog and prices; orders go through the guest client (ADR-0012), which these seed: it renews
  // itself from then on (GuestClient.ts).
  "BITREFILL_API_KEY",
  "BITREFILL_CLIENT_ID",
  "BITREFILL_CLIENT_SECRET",
  // Real money: alerts must reach a human (through the bot), and someone must be able to open the admin panel.
  "TELEGRAM_BOT_TOKEN",
  "ALERT_TELEGRAM_CHAT_ID",
  "ADMIN_ACCOUNTS"
]

/** What a mainnet .env lacks: missing values, and keys too weak to use. */
const mainnetProblems = (env: Record<string, string | undefined>) => [
  ...MAINNET_REQUIRES.filter((k) => !env[k]),
  // Purchases decodes it as hex and can't seal codes unless that gives 32 bytes.
  ...(env.REDEMPTION_KEY && Buffer.from(env.REDEMPTION_KEY, "hex").length !== 32
    ? ["REDEMPTION_KEY as 64 hex characters"]
    : []),
  ...(env.SESSION_SECRET && env.SESSION_SECRET.length < 32 ? ["SESSION_SECRET of at least 32 characters"] : [])
]

const Routes = Layer.mergeAll(
  HttpApiBuilder.layer(Api, { openapiPath: "/openapi.json" }).pipe(
    Layer.provide([
      SystemHandlers,
      CatalogHandlers,
      AuthHandlers,
      SessionHandlers,
      PurchaseHandlers,
      TelegramHandlers,
      TopUpHandlers,
      AdminHandlers,
      DepositsHandlers
    ]),
    Layer.provide(AuthorizationLive)
  ),
  // Read-only tools for other AI agents (Mcp.ts).
  McpRoute,
  // Bitrefill sends the customer's browser back here after they log in. No session here: it checks the reply and
  // forwards the code to the Settings page, which finishes connecting in the customer's own session.
  Layer.unwrap(Effect.gen(function*() {
    const connect = yield* Connect
    return HttpRouter.add(
      "GET",
      "/bitrefill/callback",
      (request) =>
        Effect.map(
          connect.callback(new URL(request.url, "http://callback").searchParams),
          (to) => HttpServerResponse.redirect(to)
        )
    )
  })),
  DepositsWebhook,
  // What the site's Content Security Policy blocked, as browsers report it.
  CspReportsRoute
).pipe(Layer.provide(Services))

const Server = Layer.unwrap(
  Effect.gen(function*() {
    const missing = (yield* Cluster) === "mainnet" ? mainnetProblems(process.env) : []
    if (missing.length > 0) return yield* Effect.die(`SOLANA_CLUSTER=mainnet also needs ${missing.join(", ")}`)
    // Refuses to start with keys that aren't the program's: every admission, settlement and payment would fail.
    if (process.env.SOLANA_OPERATOR_SECRET_KEY) {
      yield* checkKeys.pipe(Effect.provide(Solana.layer.pipe(Layer.provide(Chain.layer))))
    }
    const port = yield* Config.Port("PORT").pipe(Config.withDefault(8787))
    // On the VM, HOST=127.0.0.1 so only nginx can reach the server.
    const host = yield* Config.String("HOST").pipe(Config.option)
    const webOrigin = yield* Config.String("WEB_ORIGIN").pipe(Config.withDefault("http://localhost:3000"))
    // More sites that may call this server (exact origins, comma-separated), e.g. testnet's own domain.
    const more = (yield* Config.String("CORS_ORIGINS").pipe(Config.withDefault(""))).split(",").map((o) => o.trim())
      .filter(Boolean)
    return HttpRouter.serve(Layer.mergeAll(Routes, edge([webOrigin, ...more]))).pipe(
      Layer.provide(NodeHttpServer.layer(createServer, { port, ...(host._tag === "Some" ? { host: host.value } : {}) }))
    )
  })
)

// Run as `node src/main.ts` (pm2, pnpm start/dev); a test that imports the handlers starts nothing.
if (import.meta.main) Layer.launch(Server).pipe(NodeRuntime.runMain)
