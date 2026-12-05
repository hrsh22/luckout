/**
 * The verifier (ADR-0018): a Cloudflare Worker off our VM (apps/verifier) that holds the verifier's key. While the owner
 * has named one, every `settle` that confirms a card and every `advance` need its signature. It signs only once it has
 * read the Checkout's invoice from Bitrefill and its payment from the chain itself, so a server that was broken into can't
 * have the Vault pay the Pay Wallet for cards nobody bought.
 */
import { type PublicKey, Transaction } from "@solana/web3.js"
import { Config, Context, Data, Effect, Layer, Option, Redacted, Schedule } from "effect"
import { base58 } from "./Program.ts"
import { type Cosigner, signedBy } from "./Solana.ts"

/** The verifier looked and said no: sending it again won't change that. */
export class VerifierRefused extends Data.TaggedError("VerifierRefused")<{ readonly reason: string }> {}
/** The verifier didn't answer, or not usefully: the transaction waits and is tried again. */
export class VerifierUnavailable extends Data.TaggedError("VerifierUnavailable")<{ readonly message: string }> {}

/** The Bitrefill invoice a Checkout's money paid, which the verifier reads for itself: its id and access token. */
export interface Invoice {
  readonly id: string
  readonly token: string
}

/** Each ask gets this long; the verifier's own reads (Bitrefill, the RPC) take about a second. */
const TRY = "15 seconds"

export class Verifier extends Context.Service<Verifier, {
  /** The verifier signs as `key`, the key the program names, once it has checked `invoice` against the transaction. */
  cosigner(key: PublicKey, invoice: Invoice | undefined): Cosigner<VerifierRefused | VerifierUnavailable>
}>()("luckout/Verifier") {
  /** VERIFIER_URL (its /cosign address) and VERIFIER_TOKEN, the secret it knows our calls by. */
  static readonly layer = Layer.effect(
    Verifier,
    Effect.gen(function*() {
      const url = yield* Config.option(Config.String("VERIFIER_URL"))
      const token = yield* Config.option(Config.Redacted("VERIFIER_TOKEN"))

      const ask = (transaction: string, invoice: Invoice) =>
        Effect.gen(function*() {
          if (Option.isNone(url) || Option.isNone(token)) {
            return yield* new VerifierUnavailable({
              message: "the program has a verifier, but VERIFIER_URL or VERIFIER_TOKEN isn't set"
            })
          }
          const res = yield* Effect.tryPromise({
            try: (signal) =>
              fetch(url.value, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${Redacted.value(token.value)}` },
                body: JSON.stringify({ transaction, invoice }),
                signal
              }),
            catch: (e) =>
              new VerifierUnavailable({ message: `the verifier didn't answer: ${e instanceof Error ? e.name : e}` })
          }).pipe(
            Effect.timeoutOrElse({
              duration: TRY,
              orElse: () => Effect.fail(new VerifierUnavailable({ message: "the verifier didn't answer in time" }))
            })
          )
          const body: { signature?: string; refused?: string; error?: string } = yield* Effect.promise(() =>
            res.json().catch(() => ({}))
          )
          if (res.status === 422 && body.refused) return yield* new VerifierRefused({ reason: body.refused })
          if (res.status !== 200 || !body.signature) {
            return yield* new VerifierUnavailable({
              message: `the verifier answered HTTP ${res.status}${body.error ? `: ${body.error}` : ""}`
            })
          }
          return base58.decode(body.signature)
        })

      return Verifier.of({
        cosigner: (key, invoice) => (transaction) =>
          Effect.gen(function*() {
            // Only a guest-checkout invoice can be read back (ADR-0012); the verifier signs nothing it can't check.
            if (!invoice) {
              return yield* new VerifierRefused({
                reason: "this checkout has no Bitrefill invoice the verifier can read"
              })
            }
            const signature = yield* ask(transaction, invoice).pipe(
              Effect.retry({
                times: 2,
                schedule: Schedule.exponential("500 millis"),
                while: (e) => e._tag === "VerifierUnavailable"
              })
            )
            const message = Transaction.from(Buffer.from(transaction, "base64")).serializeMessage()
            if (signature.length !== 64 || !signedBy(key, message, signature)) {
              return yield* new VerifierUnavailable({ message: `the verifier's signature isn't ${key.toBase58()}'s` })
            }
            return { key, signature }
          })
      })
    })
  )
}
