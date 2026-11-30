import { randomInt } from "node:crypto"
import { isIP } from "node:net"
/**
 * Status of a TLY Pay Payment.
 * @category TLY Pay API
 */
export type TlyStatus =
  | "open" | "partially_paid" | "paid" | "overpaid"
  | "expired" | "cancelled" | "review_required"

/**
 * An amount in the Order's currency, as a raw integer string with its decimals.
 * @category TLY Pay API
 */
export type SourceAmount = {
  kind: "fiat"
  currency: string
  amountRaw: string
  decimals: number
}

/**
 * A TLY Pay Payment as the public API returns it: status, amount in the Order currency and timestamps.
 * @category TLY Pay API
 */
export type PaymentView = {
  paymentId: string
  orderRef: string | null
  clientRef: string | null
  status: TlyStatus
  statusVersion: number
  sourceAmount: SourceAmount
  createdAt: string
  activatedAt: string | null
  paymentExpiresAt: string
  updatedAt: string
}

/**
 * One asset customers can pay with now, as `GET /v1/store` reports it.
 * @category TLY Pay API
 */
export type PaymentAsset = {
  symbol: string
  name: string
  networks: string[]
}

/** The Store context of `GET /v1/store`, with only the fields this plugin relies on. */
export type StoreContext = {
  storeId: string
  displayName: string
  status: string
  sourceKind: string
  sourceCurrency: string
  sourceDecimals: number
  merchantDomain: string
  /** The Store has a verified wallet with an enabled network; checkout stays hidden until then. */
  paymentsReady: boolean
  paymentAssets: PaymentAsset[]
}

export const PAYMENT_ID = /^c[a-z0-9]{20}o$/
export const STORE_ID = /^s[a-z0-9]{16}t$/
export const AMOUNT_RAW = /^[1-9][0-9]{0,77}$/
export const WEBHOOK_SECRET = /^whsec_[A-Za-z0-9_-]{26,250}$/
export const EVENT_ID = /^e[a-z0-9]{20}v$/
export const WEBHOOK_ENDPOINT_ID = /^w[0-9a-z]{16}e$/
export const API_KEY = /^[\x21-\x7e]{1,255}$/
/** Payment statuses that end a Widget session as paid. */
export const PAID_STATUSES = ["paid", "overpaid"] as const
/** This installation's Payment marker: platform code `vd` plus 20 random characters. */
export const CLIENT_REF = /^vd_[0-9a-z]{20}$/
const CLIENT_REF_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz"

export function generateClientRef(): string {
  let suffix = ""
  for (let index = 0; index < 20; index++) suffix += CLIENT_REF_ALPHABET[randomInt(CLIENT_REF_ALPHABET.length)]
  return `vd_${suffix}`
}
export const TLY_STATUSES = new Set<TlyStatus>([
  "open", "partially_paid", "paid", "overpaid", "expired", "cancelled", "review_required",
])

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** Requires every listed field; additional fields are ignored so newer TLY Pay payloads stay accepted. */
export function hasFields(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return isRecord(value) && fields.every((field) => Object.hasOwn(value, field))
}

/** Reads the optional `client_ref`: a missing field (older events and Payments) reads as null. */
export function optionalClientRef(value: Record<string, unknown>): string | null | undefined {
  if (!Object.hasOwn(value, "client_ref") || value.client_ref === null) return null
  return typeof value.client_ref === "string" ? value.client_ref : undefined
}

/**
 * Returns the exact `payment_assets` list of the Store Contract, or null when its shape is wrong.
 * Every entry needs a non-empty `symbol`, a `name` and a `networks` list of strings; unknown keys
 * are dropped. An empty list is valid and means no asset is payable yet.
 */
export function parsePaymentAssets(value: unknown): PaymentAsset[] | null {
  if (!Array.isArray(value)) return null
  const assets: PaymentAsset[] = []
  for (const asset of value) {
    if (!isRecord(asset) || typeof asset.symbol !== "string" || asset.symbol === ""
      || typeof asset.name !== "string" || !Array.isArray(asset.networks)
      || asset.networks.some((network) => typeof network !== "string")) {
      return null
    }
    assets.push({ symbol: asset.symbol, name: asset.name, networks: [...asset.networks as string[]] })
  }
  return assets
}

export function requirePaymentId(value: unknown): string {
  if (typeof value !== "string" || !PAYMENT_ID.test(value)) {
    throw new TypeError("Invalid TLY Pay Payment ID")
  }
  return value
}

export function requireHttpsOrigin(value: unknown, label: string): string {
  if (typeof value !== "string") throw new TypeError(`${label} must be an HTTPS Origin`)
  let parsed: URL
  try { parsed = new URL(value) } catch { throw new TypeError(`${label} must be an HTTPS Origin`) }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port
    || parsed.pathname !== "/" || parsed.search || parsed.hash
    || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(parsed.hostname)
    || isIP(parsed.hostname) !== 0) {
    throw new TypeError(`${label} must be an HTTPS Origin`)
  }
  return parsed.origin
}

export function isRfc3339Timestamp(value: unknown): value is string {
  if (typeof value !== "string") return false
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/.exec(value)
  if (match === null) return false
  const year = Number(match[1]); const month = Number(match[2]); const day = Number(match[3])
  const hour = Number(match[4]); const minute = Number(match[5]); const second = Number(match[6])
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  const maxDay = monthDays[month - 1] ?? 0
  return year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= maxDay
    && hour <= 23 && minute <= 59 && second <= 59
    && (match[7] === undefined || Number(match[7]) <= 23 && Number(match[8]) <= 59)
}

export function validatePaymentView(value: unknown, expectedPaymentId?: string): PaymentView {
  const clientRef = isRecord(value) ? optionalClientRef(value) : undefined
  if (!hasFields(value, [
    "payment_id", "order_ref", "status", "status_version", "source_amount",
    "created_at", "activated_at", "payment_expires_at", "updated_at",
  ]) || typeof value.payment_id !== "string" || !PAYMENT_ID.test(value.payment_id)
    || expectedPaymentId !== undefined && value.payment_id !== expectedPaymentId
    || value.order_ref !== null && typeof value.order_ref !== "string"
    || clientRef === undefined
    || typeof value.status !== "string" || !TLY_STATUSES.has(value.status as TlyStatus)
    || !Number.isSafeInteger(value.status_version) || (value.status_version as number) < 1
    || !hasFields(value.source_amount, ["kind", "currency", "amount_raw", "decimals"])
    || value.source_amount.kind !== "fiat"
    || typeof value.source_amount.currency !== "string" || !/^[A-Z]{3}$/.test(value.source_amount.currency)
    || typeof value.source_amount.amount_raw !== "string" || !AMOUNT_RAW.test(value.source_amount.amount_raw)
    || !Number.isInteger(value.source_amount.decimals) || (value.source_amount.decimals as number) < 0
    || (value.source_amount.decimals as number) > 18
    || !isRfc3339Timestamp(value.created_at)
    || value.activated_at !== null && !isRfc3339Timestamp(value.activated_at)
    || !isRfc3339Timestamp(value.payment_expires_at)
    || !isRfc3339Timestamp(value.updated_at)) {
    throw new TypeError("Invalid authoritative Payment response")
  }
  return {
    paymentId: value.payment_id,
    orderRef: value.order_ref as string | null,
    clientRef,
    status: value.status as TlyStatus,
    statusVersion: value.status_version as number,
    sourceAmount: {
      kind: "fiat",
      currency: value.source_amount.currency as string,
      amountRaw: value.source_amount.amount_raw as string,
      decimals: value.source_amount.decimals as number,
    },
    createdAt: value.created_at,
    activatedAt: value.activated_at as string | null,
    paymentExpiresAt: value.payment_expires_at,
    updatedAt: value.updated_at,
  }
}
