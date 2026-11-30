import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto"

const PREFIX = "v1:"
const NONCE_BYTES = 12
const TAG_BYTES = 16
const MAX_PLAINTEXT_BYTES = 16_384
/** Shortest accepted `secretKey`: 32 characters, the size of a base64 encoded 192-bit random value. */
export const MIN_SECRET_KEY_LENGTH = 32

/** The stored value cannot be opened, for example after `secretKey` changed. */
export class SealedValueUnreadable extends Error {
  constructor() { super("TLY Pay stored connection cannot be decrypted") }
}

/**
 * Protects the stored connection (API Key, Webhook Secrets) and the pending authorization (PKCE
 * verifier, exchanged credentials) with AES-256-GCM. The key is derived from the `secretKey` the
 * Vendure host passes to `TlyPayPlugin.init()`; the record name is bound as additional data, so a
 * sealed value cannot be moved to another record. Changing `secretKey` makes saved values unreadable
 * and the shop must connect again.
 */
export class SecretBox {
  private readonly key: Buffer

  constructor(secretKey: string) {
    if (typeof secretKey !== "string" || secretKey.length < MIN_SECRET_KEY_LENGTH || !/^[\x21-\x7e]+$/.test(secretKey)) {
      throw new TypeError(`TLY Pay secretKey must be at least ${MIN_SECRET_KEY_LENGTH} printable ASCII characters`)
    }
    this.key = createHash("sha256").update("TlyPay.Vendure.connection.v1:").update(secretKey).digest()
  }

  seal(record: string, plaintext: string): string {
    const data = Buffer.from(plaintext, "utf8")
    if (data.byteLength < 1 || data.byteLength > MAX_PLAINTEXT_BYTES) throw new TypeError("Invalid sealed value")
    const nonce = randomBytes(NONCE_BYTES)
    const cipher = createCipheriv("aes-256-gcm", this.key, nonce, { authTagLength: TAG_BYTES })
    cipher.setAAD(aad(record))
    const ciphertext = Buffer.concat([cipher.update(data), cipher.final()])
    return PREFIX + Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64url")
  }

  open(record: string, sealed: string): string {
    if (typeof sealed !== "string" || !sealed.startsWith(PREFIX) || !/^[A-Za-z0-9_-]+$/.test(sealed.slice(PREFIX.length))) {
      throw new SealedValueUnreadable()
    }
    const payload = Buffer.from(sealed.slice(PREFIX.length), "base64url")
    if (payload.byteLength <= NONCE_BYTES + TAG_BYTES) throw new SealedValueUnreadable()
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.key, payload.subarray(0, NONCE_BYTES),
        { authTagLength: TAG_BYTES })
      decipher.setAAD(aad(record))
      decipher.setAuthTag(payload.subarray(NONCE_BYTES, NONCE_BYTES + TAG_BYTES))
      const plaintext = Buffer.concat([decipher.update(payload.subarray(NONCE_BYTES + TAG_BYTES)), decipher.final()])
      return new TextDecoder("utf-8", { fatal: true }).decode(plaintext)
    } catch {
      throw new SealedValueUnreadable()
    }
  }
}

function aad(record: string): Buffer {
  if (!/^[a-z_]{1,32}$/.test(record)) throw new TypeError("Invalid sealed record name")
  return Buffer.from(`TlyPay.Vendure.record.v1:${record}`)
}
