import { Config, Option, Redacted } from "effect"
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"

// What we keep secret at rest (Redemption Data, Checkout Emails, Bitrefill logins, Telegram chats) is sealed with
// AES-256-GCM under REDEMPTION_KEY and bound to what it belongs to (`aad`), so a sealed value can't be moved to another
// row.

/** REDEMPTION_KEY as 32 bytes; none if it's unset or not 64 hex characters. */
export const SealKey = Config.option(Config.Redacted("REDEMPTION_KEY")).pipe(
  Config.map((k) =>
    Option.map(k, (v) => Buffer.from(Redacted.value(v), "hex")).pipe(Option.filter((b) => b.length === 32))
  )
)

/** Bytes sealed for `aad`: nonce, tag, then the ciphertext. */
export const sealBytesWith = (key: Buffer, aad: string, data: Uint8Array) => {
  const iv = randomBytes(12)
  const c = createCipheriv("aes-256-gcm", key, iv).setAAD(Buffer.from(aad))
  const body = Buffer.concat([c.update(data), c.final()])
  return Buffer.concat([iv, c.getAuthTag(), body])
}

/** Throws if `sealed` was altered, or sealed under another key or `aad`. */
export const unsealBytesWith = (key: Buffer, aad: string, sealed: Uint8Array) => {
  const b = Buffer.from(sealed)
  // Only a full 16-byte tag: a short sealed value must not pass with a truncated one.
  const d = createDecipheriv("aes-256-gcm", key, b.subarray(0, 12), { authTagLength: 16 }).setAAD(Buffer.from(aad))
    .setAuthTag(b.subarray(12, 28))
  return Buffer.concat([d.update(b.subarray(28)), d.final()])
}

export const sealWith = (key: Buffer, aad: string, data: unknown) =>
  sealBytesWith(key, aad, Buffer.from(JSON.stringify(data))).toString("base64")

/** Throws if `sealed` was altered, or sealed under another key or `aad`. */
export const unsealWith = (key: Buffer, aad: string, sealed: string): unknown =>
  JSON.parse(unsealBytesWith(key, aad, Buffer.from(sealed, "base64")).toString())
