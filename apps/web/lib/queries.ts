"use client"

import { RegistryContext, useAtomSet, useAtomValue } from "@effect/atom-react"
import type { Category, Mode, Purchase, PurchasePage, Transfer, TransferPhase } from "@luckout/api"
import { VoucherSummary } from "@luckout/api"
import { type Duration, Effect, Option, Schedule, Stream } from "effect"
import { AsyncResult, Atom, type Reactivity } from "effect/reactivity"
import { useCallback, useContext, useRef, useState } from "react"
import { failure, Luckout, request, run, settled } from "./api.ts"
import type { ReserveView } from "./modes"
import { purchasePollMs, withNewest } from "./purchase-poll.ts"

// Every server read is an atom here, so the catalog, a card and its history share one cache: going back to results is
// instant, and hovering a card has already fetched it. Writes re-read what they change with `mutate`/`invalidate`
// (lib/api.ts) and the Reactivity keys below.

type Client = Luckout["Service"]

/** A dropped connection or an upstream that's briefly down; a declared refusal (NotFound, Unauthorized…) isn't. */
const transient = (e: unknown) => {
  const tag = (e as { _tag?: string })?._tag
  return tag === "HttpClientError" || tag === "TimedOut" || !!tag?.endsWith("Unavailable")
}

/** One call to the server, for a read: tried once more a second later if it failed in passing (lib/api.ts `request`). */
const call = <A, E>(f: (c: Client) => Effect.Effect<A, E>) =>
  request(f, { endSession: true }).pipe(
    Effect.retry({ times: 1, schedule: Schedule.spaced("1 second"), while: transient })
  )

/** The value a read has, or had before it failed or started again; undefined before its first answer. */
export const dataOf = <A, E>(r: AsyncResult.AsyncResult<A, E>): A | undefined =>
  Option.getOrUndefined(AsyncResult.value(r))

/**
 * A write a tap starts, like react-query's useMutation: `run(arg)` runs the Effect on our API's runtime and resolves
 * its result, which `result` shows (waiting while it runs, its typed error if it failed). It isn't tied to the screen:
 * leaving mid-way never cuts off a purchase half sent.
 */
export const useAction = <Arg, A, E>(f: (arg: Arg) => Effect.Effect<A, E, Luckout | Reactivity.Reactivity>) => {
  const [result, setResult] = useState<AsyncResult.AsyncResult<A, E>>(() => AsyncResult.initial())
  const latest = useRef(f)
  latest.current = f
  const start = useCallback((arg: Arg) => {
    setResult((r) => AsyncResult.waiting(r))
    return run(latest.current(arg)).then((exit) => {
      const r = AsyncResult.fromExit(exit)
      setResult(r)
      return r
    })
  }, [])
  return { result, run: start, reset: useCallback(() => setResult(AsyncResult.initial()), []) }
}

/** Reads nothing: a signed-in read while nobody is, or one switched off. */
export const idle: Atom.Atom<AsyncResult.AsyncResult<never, never>> = Atom.make(AsyncResult.initial<never, never>())

/** `atom`, or `idle` when there's nothing to read (keeps its types, which a plain `a ? atom : idle` loses). */
export const orIdle = <A, E>(
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>> | false | undefined | ""
): Atom.Atom<AsyncResult.AsyncResult<A, E>> => atom || idle

interface CacheOptions<A> {
  /** Read again on mount once its answer is older than this (default: always). */
  readonly stale?: Duration.Input
  /** How long until the next read while the tab is visible, from the latest answer; false: no polling. */
  readonly every?: (value: A | undefined) => number | false
  /** Read again whenever the tab comes back. */
  readonly focus?: boolean
  /** Read again when a write invalidates one of these (lib/api.ts `mutate`, `invalidate`). */
  readonly keys?: Reactivity.KeysInput
}

/**
 * Keeps reading while the atom is on screen: `every(value)` ms after each answer (never while the tab is hidden: a
 * read that came due then happens on coming back) and, with `focus`, whenever the tab comes back.
 */
export const live = <A, E>(
  self: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
  o: Pick<CacheOptions<A>, "every" | "focus">
) =>
  Atom.transform(self, (get) => {
    const r = get(self)
    if (typeof document === "undefined" || r.waiting) return r
    const ms = o.every?.(dataOf(r)) ?? false
    let due = false
    const timer = ms === false
      ? undefined
      : setTimeout(() => document.visibilityState === "visible" ? get.refresh(self) : (due = true), ms)
    const back = () => document.visibilityState === "visible" && (due || o.focus) && get.refresh(self)
    document.addEventListener("visibilitychange", back)
    get.addFinalizer(() => {
      clearTimeout(timer)
      document.removeEventListener("visibilitychange", back)
    })
    return r
  })

/** A read kept five minutes after the last screen using it goes, like react-query's cache. */
const kept = <A, E>(atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>) => Atom.setIdleTTL(atom, "5 minutes")

/**
 * What a screen mounts around a kept read: read again in the background on mount once stale (showing the old answer
 * meanwhile), polled and re-read as `o` says. Only in the browser: Next's server render shows it loading and never
 * calls the API.
 */
const shown = <A, E>(atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>, o: CacheOptions<A>) => {
  let a = atom
  if (o.keys) a = Luckout.runtime.factory.withReactivity(o.keys)(a)
  if (o.every || o.focus) a = live(a, o)
  return Atom.withServerValueInitial(Atom.swr(a, { staleTime: o.stale ?? 0 }))
}

/** One call, cached the way react-query did it (see CacheOptions). */
export const read = <A, E>(f: (c: Client) => Effect.Effect<A, E>, o: CacheOptions<A> = {}) =>
  shown(kept(Luckout.runtime.atom(call(f))), o)

/**
 * Reads by key, each cached like `read`. Two families: the kept read, and what a screen mounts around it. The browser
 * may let go of the second once nobody shows it (Atom.family holds them weakly); one made again finds the kept read.
 */
const cachedFamily = <K, A, E>(
  make: (k: K) => Atom.Atom<AsyncResult.AsyncResult<A, E>>,
  o: CacheOptions<A> | ((k: K) => CacheOptions<A>) = {}
) => {
  const reads = Atom.family((k: K) => kept(make(k)))
  return Atom.family((k: K) => shown(reads(k), typeof o === "function" ? o(k) : o))
}

/** `read` by key: `readFamily((id: string) => (c) => c.catalog.voucher({ params: { id } }))`. */
export const readFamily = <K, A, E>(
  f: (k: K) => (c: Client) => Effect.Effect<A, E>,
  o: CacheOptions<A> | ((k: K) => CacheOptions<A>) = {}
) => cachedFamily((k: K) => Luckout.runtime.atom(call(f(k))), o)

/**
 * Like react-query's keepPreviousData: while a new key's first read is on its way, the last key's answer stays on
 * screen (`placeholder`), marked waiting.
 */
export const useKept = <A, E>(r: AsyncResult.AsyncResult<A, E>) => {
  const last = useRef(r)
  if (!AsyncResult.isInitial(r)) last.current = r
  const placeholder = AsyncResult.isInitial(r) && !AsyncResult.isInitial(last.current)
  return { result: placeholder ? AsyncResult.waiting(last.current) : r, placeholder }
}

/** What the customer filtered the shop by; nothing set lists every card. */
export interface ShopFilters {
  readonly q: string
  readonly country: string
  readonly category: Category | ""
}

/** `near`, with no country, asks for the visitor's own: the page says which it was. */
interface BrowseKey extends ShopFilters {
  readonly near: boolean
}

const browsePages = Atom.family((k: BrowseKey) =>
  Atom.withServerValueInitial(Atom.setIdleTTL(
    Luckout.runtime.pull(Stream.paginate(0, (start: number) =>
      call((c) =>
        c.catalog.browse({
          query: {
            ...(k.q ? { q: k.q } : {}),
            ...(k.country ? { country: k.country } : k.near ? { near: "1" as const } : {}),
            ...(k.category ? { category: k.category } : {}),
            ...(start ? { start } : {})
          }
        })
      ).pipe(Effect.map((page) => [[page], Option.fromNullishOr(page.next)] as const)))),
    "5 minutes"
  ))
)

/** The catalog a page at a time; the server caches pages, so scrolling back is cheap. */
export const useBrowse = (f: ShopFilters, near = false) => {
  const atom = browsePages({
    q: f.q.trim().toLowerCase(),
    country: f.country,
    category: f.category,
    near: !f.country && near
  })
  const { result, placeholder } = useKept(useAtomValue(atom))
  const pull = useAtomSet(atom)
  const pages = dataOf(result)?.items ?? []
  return {
    result,
    pages,
    placeholder,
    hasNextPage: !placeholder && pages.at(-1)?.next !== undefined,
    loadingMore: !placeholder && result.waiting && pages.length > 0,
    more: () => pull()
  }
}

const popular = readFamily(
  (k: Pick<ShopFilters, "country" | "category">) => (c) =>
    c.catalog.popular({
      query: { ...(k.country ? { country: k.country } : {}), ...(k.category ? { category: k.category } : {}) }
    }),
  { stale: "10 minutes" }
)

/** Popular cards for the chosen country, or for the visitor's own when none is chosen (the server knows it). */
export const usePopular = (f: Pick<ShopFilters, "country" | "category">, enabled: boolean) =>
  useKept(useAtomValue(orIdle(enabled && popular({ country: f.country, category: f.category }))))

const VIEWED = "luckout.viewed"
/** Cards opened lately in this browser, newest first; kept on this device only. */
export const viewedCards = (): Array<VoucherSummary> => {
  try {
    return (JSON.parse(localStorage.getItem(VIEWED) ?? "[]") as Array<VoucherSummary>).map((v) => new VoucherSummary(v))
  } catch {
    return []
  }
}
export const rememberViewed = (
  { id, name, countryCode, countryName, currency, image, background, faceValues }: VoucherSummary
) => {
  try {
    const card = { id, name, countryCode, countryName, currency, image, background, faceValues }
    localStorage.setItem(VIEWED, JSON.stringify([card, ...viewedCards().filter((v) => v.id !== id)].slice(0, 6)))
  } catch {}
}

const voucher = readFamily(
  (id: string) => (c) => c.catalog.voucher({ params: { id } }),
  (id) => ({ stale: "1 minute", keys: { voucher: [id] } })
)
export const useVoucher = (id: string) => {
  const registry = useContext(RegistryContext)
  return { result: useAtomValue(voucher(id)), refresh: () => registry.refresh(voucher(id)) }
}

/** Fetches a card ahead of its page (a hover or focus on it), into the shared cache. */
export const useWarmVoucher = () => {
  const registry = useContext(RegistryContext)
  return (id: string) => void registry.get(voucher(id))
}

/** The search result that led to a card: it carries the logo, which a card fetched directly may not. */
const summary = Atom.family((_id: string) => Atom.keepAlive(Atom.make<VoucherSummary | null>(null)))
export const useRememberSummary = () => {
  const registry = useContext(RegistryContext)
  return (v: VoucherSummary) => registry.set(summary(v.id), v)
}
export const useSummary = (id: string) => useAtomValue(summary(id))

/** `game` -1 is Normal. */
const quote = readFamily(
  (k: { voucherId: string; value: string; game: number }) => (c) =>
    c.catalog.quote({ query: { voucherId: k.voucherId, value: k.value, ...(k.game < 0 ? {} : { game: k.game }) } }),
  (k) => ({ stale: "20 seconds", keys: { quote: [k.voucherId] } })
)
const liveQuote = Atom.family((k: { voucherId: string; value: string; game: number }) =>
  // The reserve and Bitrefill's price move: while the page is in sight the quote is renewed as it goes stale, and
  // at once on coming back to the tab, so Buy sends the terms on screen, not ones from minutes ago.
  // ponytail: a visible tab nobody looks at keeps asking, one quote simulation per 20 s and one Bitrefill price lookup a
  // minute (the server reuses a quote's price for up to a minute, or its last one, up to an hour old, while lookups
  // are busy); refetch on the Buy click instead if RPC load ever matters.
  Atom.withServerValueInitial(live(quote(k), { every: () => 20_000 }))
)

/** Off (`active` false), it keeps its last quote and isn't polled; turned on again, a stale one is read at once. */
export const useQuote = (voucherId: string, value: string | undefined, mode: Mode, active = true) => {
  const k = { voucherId, value: value ?? "", game: mode === "normal" ? -1 : mode.lucky }
  const registry = useContext(RegistryContext)
  return {
    result: useAtomValue(orIdle(!!value && (active ? liveQuote(k) : quote(k)))),
    refresh: () => value && registry.refresh(quote(k))
  }
}

/**
 * The program's public state (GET /program): Game Versions, reserve, Cashback Cap, smallest Lucky Checkout and the
 * Live Average figures. The server reads it every 15 seconds in the background and answers from that.
 */
const program = read((c) => c.program(), { stale: "30 seconds" })
export const useProgram = () => useAtomValue(program)

/** The Free Reserve and the most Cashback one card can pay now: they shape every Lucky Amount. Undefined until read. */
export const useReserve = (): ReserveView | undefined => {
  const p = dataOf(useProgram())
  return p && { free: p.reserve.free, max_cashback: p.reserve.maxCashback }
}

// The customer's purchases. A read that started before a card was marked used or unused here mustn't put the old
// state back, so each purchase remembers when the read that brought it started, and a mark made later wins over it.
const readAt = new WeakMap<Purchase, number>()
export const stamp = <A>(
  at: number,
  items: ReadonlyArray<Purchase>,
  a: A
) => (items.forEach((p) => readAt.set(p, at)), a)
const listPage = (before?: string) =>
  Effect.suspend(() => {
    const at = Date.now()
    return call((c) => c.purchases.list({ query: before ? { before } : {} })).pipe(
      Effect.map((page) => stamp(at, page.items, page))
    )
  })

/** The server's copy of a purchase marked used or unused here, and when that answer came. */
const marks = Atom.family((_token: string) =>
  Atom.keepAlive(Atom.make<ReadonlyMap<string, { readonly p: Purchase; readonly at: number }>>(new Map()))
)
export const withMarks = (m: ReadonlyMap<string, { readonly p: Purchase; readonly at: number }>) => (p: Purchase) => {
  const mark = m.get(p.id)
  return mark && mark.at > (readAt.get(p) ?? 0) ? mark.p : p
}

/** Records the server's answer to marking a card used or unused, over every copy of it already on screen. */
export const useMarkPurchase = () => {
  const registry = useContext(RegistryContext)
  return (token: string, p: Purchase) =>
    registry.update(marks(token), (m) => new Map(m).set(p.id, { p, at: Date.now() }))
}

const pending = (p: Purchase) => p.status === "pending" || p.status === "waiting"
const fresh = (p: Purchase) => Date.now() - new Date(p.createdAt).getTime() < 15 * 60_000

/**
 * The newest page, folded into the one already read on each new read (purchase-poll.ts withNewest): its purchases
 * replace their old copies and new ones go on top, and the page keeps its `next`, so older pages still line up.
 * While one on it is in progress it's read again every 4 s, or every minute once the only open ones are over 15
 * minutes old (stuck). Older pages are history; re-reading every loaded page each time would pass the 120-a-minute
 * limit. A buy, a cancel or a reclaim reads it again too.
 */
const newestPurchases = cachedFamily(
  (_token: string) =>
    Luckout.runtime.atom((get) =>
      listPage().pipe(Effect.map((newest) => {
        const before = Option.getOrUndefined(
          Option.flatMap(get.self<AsyncResult.AsyncResult<PurchasePage>>(), AsyncResult.value)
        )
        return before ? withNewest([before], newest)[0]! : newest
      }))
    ),
  {
    keys: { purchases: [] },
    every: (page) => {
      const open = page?.items.filter(pending) ?? []
      return open.length === 0 ? false : open.some(fresh) ? 4000 : 60_000
    }
  }
)

const olderPurchases = Atom.family((k: { token: string; from: string }) =>
  Atom.withServerValueInitial(
    Luckout.runtime.pull(
      Stream.paginate(
        k.from,
        (before: string) =>
          listPage(before).pipe(Effect.map((page) => [[page], Option.fromNullishOr(page.next)] as const))
      )
    )
  )
)

type Marks = ReadonlyMap<string, { readonly p: Purchase; readonly at: number }>
const noMarks = Atom.make<Marks>(new Map())

/** The customer's purchases, newest first, a page of 100 at a time. */
export const usePurchases = (token: string | undefined) => {
  const registry = useContext(RegistryContext)
  const result = useAtomValue(orIdle(token && newestPurchases(token)))
  const first = dataOf(result)
  // Older pages are read only once asked for: mounting them reads the first of them.
  const [wanted, setWanted] = useState(false)
  const older = token && first?.next ? olderPurchases({ token, from: first.next }) : undefined
  const olderResult = useAtomValue(orIdle(wanted && older))
  const m = useAtomValue(token ? marks(token) : noMarks)
  const pages = first ? [first, ...(dataOf(olderResult)?.items ?? [])] : undefined
  return {
    result,
    purchases: pages?.flatMap((p) => p.items).map(withMarks(m)),
    hasNextPage: pages?.at(-1)?.next !== undefined,
    loadingMore: olderResult.waiting,
    more: () => {
      if (!older) return
      if (!wanted) setWanted(true)
      else registry.set(older, undefined)
    }
  }
}

const purchase = cachedFamily(
  (k: { token: string; id: string }) =>
    Luckout.runtime.atom(Effect.suspend(() => {
      const at = Date.now()
      return call((c) => c.purchases.get({ params: { id: k.id } })).pipe(Effect.map((p) => stamp(at, [p], p)))
    })),
  // Under "purchases", so whatever re-reads the list (a cancel, a reclaim, a new buy) re-reads this too.
  (k) => ({ keys: { purchases: [k.id] }, every: (p) => purchasePollMs(p) })
)

/**
 * Follows a purchase until it settles, starting from what the buy returned, so the page never shows a stale
 * "in progress". A failed check is tried again at the next interval: one network error must not leave a
 * charged customer on "Getting your code".
 */
export const usePolledPurchase = (p: Purchase | undefined, token: string | undefined) => {
  const r = useAtomValue(orIdle(!!p && !!token && purchase({ token, id: p.id })))
  const m = useAtomValue(token ? marks(token) : noMarks)
  const latest = dataOf(r) ?? p
  return latest && withMarks(m)(latest)
}

/**
 * The Checkout Email Bitrefill gets with each card (ADR-0012). `needed` is false where buying takes none (testnet,
 * or they connected their own Bitrefill account: `bitrefill`, missing where connecting isn't offered).
 */
const checkoutEmail = readFamily((_token: string) => (c) => c.purchases.checkoutEmail(), {
  stale: "5 minutes",
  keys: { checkoutEmail: [] }
})
export const useCheckoutEmail = (token: string | undefined) => useAtomValue(orIdle(token && checkoutEmail(token)))

/** Saves the Checkout Email; the server checks it and answers with what it kept, which the reads then show. */
export const useSaveCheckoutEmail = (token: string | undefined) =>
  useAction((email: string) =>
    request((c) => c.purchases.setCheckoutEmail({ payload: { email } }), { endSession: !!token }).pipe(
      settled({ checkoutEmail: [] })
    )
  )

/** Whether Telegram is linked (in Privy; the server reads it at sign-in) and the bot to open. */
const telegram = readFamily((_token: string) => (c) => c.telegram.status(), { focus: true, keys: { telegram: [] } })
export const useTelegram = (token: string | undefined) => useAtomValue(orIdle(token && telegram(token)))

/** Phases where the customer's money is still moving, or waiting on them: polled often. */
export const ACTIVE_PHASES: ReadonlySet<TransferPhase> = new Set(["awaiting-transfer", "incomplete", "swapping"])

/** Top-Ups 1Click has (or that we know were paid) and is delivering: not a quote still waiting for its transfer, nor one paid short. */
export const arriving = (list: ReadonlyArray<Transfer>) =>
  list.filter((t) => t.phase === "swapping" || (t.phase === "awaiting-transfer" && !!t.depositTx))

/**
 * The customer's 1Click Top-Ups (still moving, or ended in the last day), from the server so they survive a closed
 * tab. Checked often while one is moving.
 */
const transfers = readFamily((_token: string) => (c) => c.topup.transfers(), {
  focus: true,
  keys: { transfers: [] },
  every: (list) => list?.some((t) => ACTIVE_PHASES.has(t.phase)) ? 8000 : 60_000
})
export const useTransfers = (token: string | undefined) => useAtomValue(orIdle(token && transfers(token)))

/**
 * The Balance's Activity (Wallet), newest first. Its first page is read on every page, for the balance chip's dot:
 * again every minute, every 5 s while a card bought in the last 15 minutes is on its way, when the tab comes back, and
 * after a buy. Older pages once asked for.
 */
const newestActivity = readFamily((_token: string) => (c) => c.purchases.activity({ query: {} }), {
  focus: true,
  keys: { activity: [], purchases: [] },
  every: (page) =>
    page?.items.some((a) => a.kind === "card" && pending(a.purchase) && fresh(a.purchase)) ? 5000 : 60_000
})
const olderActivity = Atom.family((k: { token: string; from: string }) =>
  Atom.withServerValueInitial(
    Luckout.runtime.pull(
      Stream.paginate(
        k.from,
        (before: string) =>
          call((c) => c.purchases.activity({ query: { before } })).pipe(
            Effect.map((page) => [[page], Option.fromNullishOr(page.next)] as const)
          )
      )
    )
  )
)
export const useActivity = (token: string | undefined) => {
  const registry = useContext(RegistryContext)
  const result = useAtomValue(orIdle(token && newestActivity(token)))
  const first = dataOf(result)
  const [wanted, setWanted] = useState(false)
  const older = token && first?.next ? olderActivity({ token, from: first.next }) : undefined
  const olderResult = useAtomValue(orIdle(wanted && older))
  const pages = first ? [first, ...(dataOf(olderResult)?.items ?? [])] : undefined
  return {
    first,
    /** Its first page is being read again: what shows may be an older answer. */
    waiting: result.waiting,
    /** Why the first page couldn't be read; undefined unless it failed. */
    error: failure(result),
    items: pages?.flatMap((p) => p.items),
    hasNextPage: pages?.at(-1)?.next !== undefined,
    loadingMore: olderResult.waiting,
    more: () => {
      if (!older) return
      if (!wanted) setWanted(true)
      else registry.set(older, undefined)
    }
  }
}

/**
 * The customer's Deposit Address, whether its one-time approval stands, the USDC waiting there and any USDT or ORE
 * there (ADR-0015). Read again every 20 seconds while it's on screen: deposits land by themselves.
 */
const depositAddress = readFamily((_token: string) => (c) => c.deposits.address(), {
  focus: true,
  keys: { depositAddress: [] },
  every: () => 20_000
})
export const useDepositAddress = (token: string | undefined) => useAtomValue(orIdle(token && depositAddress(token)))

/**
 * What a withdrawal to `to` pays to open its USDC account (micro-USDC): 0 when it has one. It follows SOL's price, so
 * it's read again every 30 seconds while on screen; the server refuses a withdrawal whose fee rose past the one shown.
 */
const withdrawalFee = readFamily(
  (k: { token: string; to: string }) => (c) => c.deposits.withdrawalFee({ query: { to: k.to } }),
  { every: () => 30_000 }
)
export const useWithdrawalFee = (token: string | undefined, to: string | undefined) =>
  useAtomValue(orIdle(!!token && !!to && withdrawalFee({ token, to })))

/** The tokens a Top-Up takes: 1Click's from other chains, and the swap-paid ones (USDT, ORE) at the Deposit Address. */
const topUpAssets = readFamily((_token: string) => (c) => c.topup.assets(), { stale: "5 minutes" })
export const useTopUpAssets = (token: string | undefined) => useAtomValue(orIdle(token && topUpAssets(token)))

/** Whether the signed-in account may open the admin panel; decides the menu link. */
const isAdmin = Atom.family((_token: string) =>
  Atom.keepAlive(
    Atom.withServerValueInitial(
      Luckout.runtime.atom(call((c) => c.admin.me()).pipe(Effect.as(true), Effect.orElseSucceed(() => false)))
    )
  )
)
export const useIsAdmin = (token: string | undefined) => dataOf(useAtomValue(orIdle(token && isAdmin(token)))) === true
/**
 * For the admin panel's frame: true for an admin, false only when the server says the page doesn't exist; any other
 * failure (the API unreachable) stays one, so an admin offline isn't told "No page here".
 */
const adminCheck = Atom.family((_token: string) =>
  Atom.withServerValueInitial(
    Luckout.runtime.atom(
      call((c) => c.admin.me()).pipe(Effect.as(true), Effect.catchTag("NotFound", () => Effect.succeed(false)))
    )
  )
)
export const useAdminCheck = (token: string | undefined) => {
  const registry = useContext(RegistryContext)
  const r = useAtomValue(orIdle(token && adminCheck(token)))
  return {
    admin: dataOf(r),
    error: failure(r),
    retry: () => token && registry.refresh(adminCheck(token))
  }
}

/** Whether purchases can start: an admin may have stopped sales, the owner paused the program, or Bitrefill's order limit is reached. */
const shopStatus = read((c) => c.status(), {
  stale: "20 seconds",
  keys: { shopStatus: [] },
  // At the order limit, checked again just after the time it reopens.
  every: (s) => Math.min(60_000, Math.max(5_000, (s?.reopensAt ?? Infinity) - Date.now() + 2_000))
})
export const useShopStatus = () => useAtomValue(shopStatus)
