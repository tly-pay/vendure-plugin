import { createHmac, timingSafeEqual } from "node:crypto"
import { AMOUNT_RAW, EVENT_ID, hasFields, isRecord, isRfc3339Timestamp, optionalClientRef, PAYMENT_ID, TLY_STATUSES, TlyStatus,
  WEBHOOK_SECRET } from "./contracts"

export const PAYMENT_UPDATED = "payment.updated"
/** TLY Pay's connection check, sent once when a connection is established. */
export const CONNECTION_CHECK = "endpoint.ping"

/**
 * A request whose headers, timestamp and signature are verified. `secret` is the configured Secret
 * (current or pending) that matched; the connection check answer is signed with it.
 */
export type SignedRequest = {
  secret: string
  /** `x-tly-webhook-timestamp` exactly as received. */
  timestamp: string
  eventId: string
  /** The body's `event_type`, or null when it is missing or not a string. */
  eventType: string | null
  body: unknown
}

/** Missing or malformed headers, a timestamp out of tolerance or no matching Secret: answered 401. */
export class WebhookUnauthorized extends TypeError {}

/** A verified request whose body or envelope is invalid; retrying cannot fix it, answered 400. */
export class InvalidSignedEvent extends TypeError {}

/**
 * A verified event with only the fields that decide ownership. Every Payment event of the Store
 * arrives, also those of other installations with other sources, so the Payment business fields are
 * validated by `validateEventPayment` only once the event belongs to a known local Payment.
 */
export type SignedPaymentEvent = {
  schemaVersion: "1"
  eventId: string
  eventType: "payment.updated"
  paymentId: string
  /** Signed `order_ref` when it is a string; any other value reads as null for intent recovery. */
  orderRef: string | null
  /** Installation marker of the Payment creator; null when absent (older events, direct API use). */
  clientRef: string | null
  statusVersion: number
  /** Parsed signed body, read by `validateEventPayment`. */
  body: Record<string, unknown>
}

/** Payment business fields of a verified event of a known local Payment. */
export type SignedPaymentFields = {
  occurredAt: string
  orderRef: string | null
  status: TlyStatus
  sourceCurrency: string
  sourceAmountRaw: string
  sourceDecimals: number
  createdAt: string
  paymentExpiresAt: string
  updatedAt: string
}

/** A signed event of a known local Payment carries invalid Payment fields; retrying cannot fix it. */
export class InvalidEventPayment extends TypeError {
  constructor() { super("Invalid signed Payment fields") }
}

export function verifySignedRequest(body: Uint8Array, headers: Record<string, string | undefined>,
  secrets: string[], nowSecs: number, toleranceSecs: number): SignedRequest {
  if (!(body instanceof Uint8Array) || body.byteLength < 1 || body.byteLength > 65_536
    || headers["content-type"] !== "application/json"
    || typeof headers["x-tly-webhook-id"] !== "string" || !EVENT_ID.test(headers["x-tly-webhook-id"])
    || typeof headers["x-tly-webhook-timestamp"] !== "string"
    || !/^(?:0|[1-9][0-9]{0,18})$/.test(headers["x-tly-webhook-timestamp"])
    || typeof headers["x-tly-webhook-signature"] !== "string"
    || !/^v1=[0-9a-f]{64}$/.test(headers["x-tly-webhook-signature"])
    || !Number.isSafeInteger(nowSecs) || !Number.isSafeInteger(toleranceSecs)
    || toleranceSecs < 1 || toleranceSecs > 3600 || secrets.length < 1 || secrets.length > 2
    || new Set(secrets).size !== secrets.length || secrets.some((secret) => !WEBHOOK_SECRET.test(secret))) {
    throw new WebhookUnauthorized("Invalid signed Webhook")
  }
  const timestamp = Number(headers["x-tly-webhook-timestamp"])
  if (!Number.isSafeInteger(timestamp) || Math.abs(nowSecs - timestamp) > toleranceSecs) {
    throw new WebhookUnauthorized("Invalid Webhook timestamp")
  }
  const signed = Buffer.from(headers["x-tly-webhook-signature"].slice(3), "hex")
  const message = Buffer.concat([Buffer.from(`${timestamp}.`), Buffer.from(body)])
  const matched = secrets.filter((secret) => timingSafeEqual(signed, createHmac("sha256", secret).update(message).digest()))
  if (matched.length !== 1) throw new WebhookUnauthorized("Invalid Webhook signature")
  let parsed: unknown
  try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)) }
  catch (error) { throw new InvalidSignedEvent("Invalid Webhook JSON", { cause: error }) }
  return {
    secret: matched[0]!, timestamp: headers["x-tly-webhook-timestamp"], eventId: headers["x-tly-webhook-id"],
    eventType: hasFields(parsed, ["event_type"]) && typeof parsed.event_type === "string" ? parsed.event_type : null,
    body: parsed,
  }
}

/**
 * Checks a verified `endpoint.ping`: its envelope, Header and Body Event ID, and the named Endpoint,
 * which must be the one the saved connection holds.
 */
export function verifyConnectionCheck(request: SignedRequest, endpointId: string): void {
  const parsed = request.body
  if (!hasFields(parsed, ["schema_version", "event_id", "event_type", "occurred_at", "data"])
    || parsed.schema_version !== "1" || parsed.event_type !== CONNECTION_CHECK || parsed.event_id !== request.eventId
    || !isRfc3339Timestamp(parsed.occurred_at) || !hasFields(parsed.data, ["webhook_endpoint_id"])
    || typeof parsed.data.webhook_endpoint_id !== "string" || endpointId === ""
    || parsed.data.webhook_endpoint_id !== endpointId) {
    throw new InvalidSignedEvent("Invalid connection check")
  }
}

/** The ownership fields of a verified `payment.updated` Event. */
export function paymentEvent(request: SignedRequest): SignedPaymentEvent {
  const parsed = request.body
  const clientRef = hasFields(parsed, ["data"]) && isRecord(parsed.data) ? optionalClientRef(parsed.data) : undefined
  if (!hasFields(parsed, ["schema_version", "event_id", "event_type", "data"])
    || parsed.schema_version !== "1" || parsed.event_type !== PAYMENT_UPDATED
    || parsed.event_id !== request.eventId || !isRecord(parsed.data)
    || clientRef === undefined
    || !hasFields(parsed.data, ["payment_id", "status_version"])
    || typeof parsed.data.payment_id !== "string" || !PAYMENT_ID.test(parsed.data.payment_id)
    || !Number.isSafeInteger(parsed.data.status_version) || (parsed.data.status_version as number) < 1) {
    throw new InvalidSignedEvent("Invalid signed Payment Event")
  }
  const data = parsed.data as Record<string, unknown>
  return {
    schemaVersion: "1", eventId: parsed.event_id as string, eventType: "payment.updated",
    paymentId: data.payment_id as string,
    orderRef: typeof data.order_ref === "string" ? data.order_ref : null, clientRef,
    statusVersion: data.status_version as number, body: parsed,
  }
}

/** Validates the Payment business fields of a verified event of a known local Payment. */
export function validateEventPayment(event: SignedPaymentEvent): SignedPaymentFields {
  const data = event.body.data as Record<string, unknown>
  const amount = data.source_amount
  if (!isRfc3339Timestamp(event.body.occurred_at)
    || !hasFields(data, ["order_ref", "status", "source_amount", "created_at", "payment_expires_at", "updated_at"])
    || data.order_ref !== null && typeof data.order_ref !== "string"
    || typeof data.status !== "string" || !TLY_STATUSES.has(data.status as never)
    || !hasFields(amount, ["kind", "currency", "amount_raw", "decimals"])
    || amount.kind !== "fiat"
    || typeof amount.currency !== "string" || !/^[A-Z]{3}$/.test(amount.currency)
    || typeof amount.amount_raw !== "string" || !AMOUNT_RAW.test(amount.amount_raw)
    || !Number.isInteger(amount.decimals) || (amount.decimals as number) < 0 || (amount.decimals as number) > 18
    || !isRfc3339Timestamp(data.created_at) || !isRfc3339Timestamp(data.payment_expires_at)
    || !isRfc3339Timestamp(data.updated_at)) {
    throw new InvalidEventPayment()
  }
  return {
    occurredAt: event.body.occurred_at as string, orderRef: data.order_ref as string | null,
    status: data.status as TlyStatus, sourceCurrency: amount.currency, sourceAmountRaw: amount.amount_raw,
    sourceDecimals: amount.decimals as number, createdAt: data.created_at as string,
    paymentExpiresAt: data.payment_expires_at as string, updatedAt: data.updated_at as string,
  }
}
