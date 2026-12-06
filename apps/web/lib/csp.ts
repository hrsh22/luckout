/**
 * The Content Security Policy (Privy's security checklist; nextjs.org/docs/app/guides/content-security-policy).
 *
 * Scripts run only with this page view's nonce, or when a script that has it loads them ('strict-dynamic'): an
 * injected <script> or inline handler doesn't run, and the hosts after the nonce only matter to browsers too old for
 * 'strict-dynamic'. Privy keeps its session in this origin's storage, so a script that ran here could sign with the
 * customer's wallet. Connections, frames and images go only to the hosts below.
 */

/** Privy's window and API, its RPC, and WalletConnect's (Privy's CSP guide). */
const PRIVY = ["https://auth.privy.io"]
const PRIVY_CONNECT = [
  "https://*.rpc.privy.systems",
  "wss://relay.walletconnect.com",
  "wss://relay.walletconnect.org",
  "wss://www.walletlink.org",
  "https://explorer-api.walletconnect.com"
]
const WALLETCONNECT_FRAMES = ["https://verify.walletconnect.com", "https://verify.walletconnect.org"]
/** Telegram's sign-in and Cloudflare Turnstile, the invisible CAPTCHA in Privy's window. */
const TELEGRAM_FRAME = "https://oauth.telegram.org"
const TELEGRAM_SCRIPT = "https://telegram.org"
const TURNSTILE = "https://challenges.cloudflare.com"
/** Product logos come from Bitrefill's image CDN (lib/format.ts productImage). */
const BITREFILL_IMAGES = "https://www.bitrefill.com"
/** Wallet logos in Privy's "Continue with a wallet" list. */
const WALLET_LOGOS = "https://explorer-api.walletconnect.com"
/** Privy reads Solana through the public endpoint when no RPC is given to it. */
const SOLANA_RPC: Record<string, string> = {
  mainnet: "https://api.mainnet-beta.solana.com",
  devnet: "https://api.devnet.solana.com"
}
/** Vercel's toolbar, on preview deployments (staging) only. */
const VERCEL_LIVE = "https://vercel.live"

export type CspOptions = {
  readonly nonce: string
  /** Our API's origin (NEXT_PUBLIC_API_URL): every call, and where violations are reported. */
  readonly api: string
  readonly cluster: string
  /** `next dev`: React's dev build needs eval for its error overlay. */
  readonly dev: boolean
  /** A Vercel preview deployment, where Vercel adds its toolbar. */
  readonly preview: boolean
  /** Privy on our own domain (privyAppOrigin), where Privy keeps its tokens in HttpOnly cookies: production only. */
  readonly privyApp?: string | undefined
}

/**
 * Privy's API on our domain, privy.<site>: the CNAME Privy's HttpOnly cookies ask for, so they're set on our domain and
 * reach our API but no script on the page.
 */
export const privyAppOrigin = (site: string) => `https://privy.${new URL(site).hostname.replace(/^www\./, "")}`

/** Where browsers send violations: our API logs each and tells the admins of a new one once a day (CspReports.ts). */
export const reportUrl = (api: string) => `${new URL(api).origin}/csp-report`

export const contentSecurityPolicy = ({ nonce, api, cluster, dev, preview, privyApp }: CspOptions) => {
  const apiOrigin = new URL(api).origin
  const privy = [...PRIVY, ...(privyApp ? [privyApp] : [])]
  const live = preview ? [VERCEL_LIVE] : []
  const directives: Record<string, ReadonlyArray<string>> = {
    "default-src": ["'self'"],
    "script-src": [
      "'self'",
      `'nonce-${nonce}'`,
      "'strict-dynamic'",
      TURNSTILE,
      TELEGRAM_SCRIPT,
      ...live,
      ...(dev ? ["'unsafe-eval'"] : [])
    ],
    // Privy's window and our components set inline styles; styles can't run code.
    "style-src": ["'self'", "'unsafe-inline'"],
    "img-src": ["'self'", "data:", "blob:", BITREFILL_IMAGES, WALLET_LOGOS, ...live],
    "font-src": ["'self'", ...live],
    "connect-src": [
      "'self'",
      apiOrigin,
      ...privy,
      ...PRIVY_CONNECT,
      ...(SOLANA_RPC[cluster] ? [SOLANA_RPC[cluster]] : []),
      ...live,
      // `next dev` reloads over a WebSocket to itself.
      ...(dev ? ["ws:"] : [])
    ],
    "frame-src": [...privy, ...WALLETCONNECT_FRAMES, TELEGRAM_FRAME, TURNSTILE, ...live],
    "child-src": [...privy, ...WALLETCONNECT_FRAMES],
    "worker-src": ["'self'", "blob:"],
    "manifest-src": ["'self'"],
    "object-src": ["'none'"],
    "base-uri": ["'self'"],
    "form-action": ["'self'"],
    "frame-ancestors": ["'none'"],
    "report-uri": [reportUrl(api)],
    "report-to": ["csp"]
  }
  if (!dev) directives["upgrade-insecure-requests"] = []
  return Object.entries(directives).map(([name, values]) => [name, ...values].join(" ")).join("; ")
}

/** The Reporting API's endpoint list, which `report-to csp` names. */
export const reportingEndpoints = (api: string) => `csp="${reportUrl(api)}"`
