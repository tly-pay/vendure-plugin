import { createHash, randomBytes } from "node:crypto"
import { Logger } from "@vendure/core"
import { Connection } from "./connection"
import { CLIENT_REF, isRecord, PaymentView } from "./contracts"
import { hostedCheckoutUrl } from "./hosted-checkout"
import { PublicApiClient, TlyApiError } from "./public-api"
import { ReleaseConfig } from "./release-config"

const LOG_CONTEXT = "TlyPay"

/**
 * One durable Payment creation intent. It is stored before `POST /v1/payments` and keeps the exact
 * request body and Idempotency-Key, so replaying it into the same Store returns the same Payment.
 */
export type PaymentAssociation = {
  id: string
  channelToken: string
  orderCode: string
  paymentMethodCode: string
  attemptNo: number
  storeId: string
  idempotencyKey: string
  requestHash: string
  requestBody: string
  state: "creating" | "bound" | "failed"
  err: string | null
  createdAt: Date
  /** Start of the latest recovery replay, null until recovery first replays the intent. */
  lastAttemptAt: Date | null
  paymentId: string | null
  hostedUrl: string | null
  status: PaymentView["status"] | null
  statusVersion: number
}

export type AssociationInput = Pick<PaymentAssociation, "channelToken" | "orderCode" | "paymentMethodCode"
  | "attemptNo" | "storeId" | "idempotencyKey" | "requestHash" | "requestBody">

export interface AssociationStore {
  /**
   * Returns the intent of this Channel, Order, PaymentMethod and attempt with the same requestHash
   * unless it failed; otherwise commits the input as a new `creating` intent and returns it.
   */
  reserve(input: AssociationInput): Promise<PaymentAssociation>
  /**
   * Sets the Payment ID, Hosted URL and state `bound` only where the Payment ID is null or equal, and
   * returns the stored row. A different stored Payment ID stays unchanged.
   */
  bindPayment(id: string, paymentId: string, hostedUrl: string): Promise<PaymentAssociation>
  /** Sets state `failed` and err on a `creating` intent. */
  markFailed(id: string, err: string): Promise<void>
  /** Sets lastAttemptAt of a `creating` intent before recovery replays it. */
  recordAttempt(id: string, at: Date): Promise<void>
  /** Stores the authoritative status only when its version is newer, and returns the stored row. */
  recordAuthority(id: string, view: PaymentView): Promise<PaymentAssociation>
  /** The association bound to this Payment ID, or null. */
  findByPaymentId(paymentId: string): Promise<PaymentAssociation | null>
  /** Every intent of this Channel and Order, newest first. */
  findOrderIntents(channelToken: string, orderCode: string): Promise<PaymentAssociation[]>
  /** `creating` intents whose order code equals this order_ref, newest first. */
  findCreatingIntents(orderCode: string): Promise<PaymentAssociation[]>
  /**
   * One bounded batch of `creating` intents created before this time, least recently attempted
   * first: never attempted (lastAttemptAt null) first, then oldest lastAttemptAt, then oldest
   * createdAt. Intents that keep failing (for example on 401) then rotate behind the others.
   */
  findRecoverable(createdBefore: Date): Promise<PaymentAssociation[]>
}

export type CheckoutMode = "embedded" | "hosted"

export type CreatePaymentInput = {
  channelToken: string
  orderCode: string
  paymentMethodCode: string
  amountMinor: number
  currencyCode: string
  /** Mode of a new intent; an Order that already has a reusable intent keeps the mode it was created with. */
  checkoutMode: CheckoutMode
  /**
   * Storefront page the customer returns to after payment: the Widget goes there in embedded mode, where
   * it is required; the paid Hosted page links back to it in hosted mode, where it is optional.
   */
  returnUrl: string | null
}

/** The connected Store facts a Payment is created against. */
export type StoreBinding = Pick<Connection, "storeId" | "sourceCurrency" | "sourceDecimals" | "merchantDomain">

/** Recovery of a webhook's unknown Payment: bound to it, retry later, or not created here. */
export type EventRecovery =
  | { outcome: "bound"; association: PaymentAssociation }
  | { outcome: "pending" }
  | { outcome: "none" }

/** The storefront's input cannot create a Payment; `code` is a stable, non-sensitive reason. */
export class CheckoutRejected extends TypeError {
  constructor(readonly code: string) { super(`TLY Pay checkout rejected: ${code}`) }
}

export function amountRaw(amountMinor: number, decimals: number): string {
  if (!Number.isSafeInteger(amountMinor) || amountMinor < 1 || decimals < 0 || decimals > 18) {
    throw new TypeError("Vendure amount is invalid")
  }
  return BigInt(amountMinor).toString()
}

/** Whether a stored creation body asked for embedded checkout (it carries `checkout_origin`). */
export function embeddedBody(requestBody: string): boolean {
  try {
    const body: unknown = JSON.parse(requestBody)
    return body !== null && typeof body === "object" && typeof (body as Record<string, unknown>).checkout_origin === "string"
  } catch { return false }
}

/**
 * The HTTPS storefront page the customer returns to after payment: port 443, no credentials or
 * fragment. In embedded mode its Origin becomes `checkout_origin`; a hosted body carries it without
 * one. The website registered on the TLY Pay Store is optional and does not limit the storefront:
 * TLY Pay accepts any HTTPS checkout origin and records it on the Payment.
 */
export function validReturnUrl(value: string | null): URL {
  let url: URL
  try { url = new URL(value ?? "") } catch { throw new CheckoutRejected("return_url_invalid") }
  if (url.protocol !== "https:" || url.username || url.password || url.hash || value!.length > 2048
    || url.port !== "" && url.port !== "443") {
    throw new CheckoutRejected("return_url_invalid")
  }
  return url
}

/** The hosted return page, or null for an unusable one, which is left out. */
function usableReturnUrl(value: string): URL | null {
  try {
    return validReturnUrl(value)
  } catch {
    return null
  }
}

const CLOSED_STATUSES = new Set(["expired", "cancelled"])

export class TlyPayCreationService {
  constructor(private readonly api: PublicApiClient, private readonly associations: AssociationStore,
    private readonly options: Pick<ReleaseConfig, "widgetOrigin" | "paymentRecoveryDelaySecs">,
    private readonly clientRef: string, private readonly store: () => Promise<StoreBinding>) {
    if (!CLIENT_REF.test(clientRef)) throw new TypeError("TLY Pay client_ref is invalid")
  }

  /**
   * Returns the Order's Payment. A reusable intent of the connected Store for the same payment method,
   * currency and amount, not failed, expired or cancelled, is replayed with its own body and key (so it
   * keeps its checkout mode) and checked against its own currency and amount, also after the TLY Store
   * changed its pricing currency. Only a new Payment needs `newPaymentAllowed` (`checkout_unavailable`)
   * and the Store's current currency (`currency_mismatch`); its intent is committed before
   * `POST /v1/payments`.
   */
  async createOrRecover(input: CreatePaymentInput,
    newPaymentAllowed: () => Promise<boolean> = async () => true): Promise<PaymentAssociation & { view: PaymentView }> {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(input.channelToken)
      || !/^\S{1,128}$/.test(input.orderCode)
      || !/^[a-z0-9_-]{1,64}$/.test(input.paymentMethodCode)
      || !/^[A-Z]{3}$/.test(input.currencyCode)) {
      throw new TypeError("Vendure Payment association is invalid")
    }
    const store = await this.store()
    const raw = amountRaw(input.amountMinor, store.sourceDecimals)
    const intents = await this.associations.findOrderIntents(input.channelToken, input.orderCode)
    let association = intents.find((intent) => intent.state !== "failed" && intent.storeId === store.storeId
      && intent.paymentMethodCode === input.paymentMethodCode
      && !(intent.status !== null && CLOSED_STATUSES.has(intent.status))
      && sameSource(intent.requestBody, input.currencyCode, raw))
    if (association === undefined) {
      if (!await newPaymentAllowed()) throw new CheckoutRejected("checkout_unavailable")
      if (input.currencyCode !== store.sourceCurrency) throw new CheckoutRejected("currency_mismatch")
      association = await this.reserve(input, store, raw, intents.length + 1)
    }
    const bound = association.state === "bound" ? association : await this.submit(association)
    if (bound === "failed") throw new CheckoutRejected("payment_rejected")
    if (bound === "pending") throw new Error("TLY Pay Payment creation is pending")
    const paymentId = bound.paymentId
    if (paymentId === null) throw new TypeError("Vendure Payment association was not persisted")
    const view = await this.api.getPayment(paymentId)
    // An intent does not store the decimals; the Store's apply while it prices in the intent's currency.
    const decimals = input.currencyCode === store.sourceCurrency ? store.sourceDecimals : null
    if (view.orderRef !== input.orderCode || view.clientRef !== this.clientRef || view.sourceAmount.currency !== input.currencyCode
      || view.sourceAmount.amountRaw !== raw || decimals !== null && view.sourceAmount.decimals !== decimals) {
      throw new TypeError("TLY Payment differs from Vendure order")
    }
    const current = await this.associations.recordAuthority(bound.id, view)
    if (current.paymentId !== paymentId || current.hostedUrl !== hostedCheckoutUrl(this.options.widgetOrigin, paymentId)) {
      throw new TypeError("Vendure Payment association was not persisted")
    }
    return { ...current, view }
  }

  private async reserve(input: CreatePaymentInput, store: StoreBinding, raw: string,
    attemptNo: number): Promise<PaymentAssociation> {
    const body: Record<string, unknown> = {
      order_ref: input.orderCode,
      client_ref: this.clientRef,
      source_amount: { kind: "fiat", currency: store.sourceCurrency, amount_raw: raw },
    }
    if (input.checkoutMode === "embedded") {
      const returnUrl = validReturnUrl(input.returnUrl)
      body.checkout_origin = returnUrl.origin
      body.return_url = returnUrl.toString()
    } else if (input.returnUrl !== null) {
      // Hosted: the paid Hosted page shows a button back to this page; only embedded sends checkout_origin.
      // An unusable page (an http:// development storefront, say) only loses that button, so it is left
      // out rather than failing a checkout that never needed it before.
      const returnUrl = usableReturnUrl(input.returnUrl)
      if (returnUrl !== null) body.return_url = returnUrl.toString()
    }
    const requestBody = JSON.stringify(body)
    const requestHash = createHash("sha256").update(JSON.stringify([
      store.storeId, input.channelToken, input.orderCode, input.paymentMethodCode, attemptNo, requestBody,
    ])).digest("hex")
    const association = await this.associations.reserve({
      channelToken: input.channelToken,
      orderCode: input.orderCode,
      paymentMethodCode: input.paymentMethodCode,
      attemptNo,
      storeId: store.storeId,
      idempotencyKey: `vendure_${randomBytes(32).toString("base64url")}`,
      requestHash,
      requestBody,
    })
    if (association.requestHash !== requestHash || association.requestBody !== requestBody
      || association.storeId !== store.storeId || association.state === "failed") {
      throw new TypeError("Vendure Payment association changed")
    }
    return association
  }

  /**
   * Webhook trigger: replays this order_ref's `creating` intents, newest first, until one binds to
   * the event's Payment. A transient replay failure answers `pending` so TLY Pay retries the event.
   */
  async recoverForEvent(orderRef: string, paymentId: string): Promise<EventRecovery> {
    const intents = await this.associations.findCreatingIntents(orderRef)
    if (intents.length === 0) return { outcome: "none" }
    let storeId: string
    try { storeId = (await this.store()).storeId } catch { return { outcome: "pending" } }
    let pending = false
    for (const intent of intents) {
      const result = await this.replay(intent, storeId, new Date())
      if (result === "pending") pending = true
      else if (result !== "failed" && result.paymentId === paymentId) return { outcome: "bound", association: result }
    }
    return pending ? { outcome: "pending" } : { outcome: "none" }
  }

  /**
   * Scheduled trigger: replays one batch of `creating` intents older than the recovery delay. The
   * host runs it from a Vendure ScheduledTask; intents still pending are picked up by a later run.
   */
  async recoverDue(now: Date = new Date()): Promise<{ bound: number; failed: number; pending: number }> {
    const counts = { bound: 0, failed: 0, pending: 0 }
    const intents = await this.associations.findRecoverable(
      new Date(now.getTime() - this.options.paymentRecoveryDelaySecs * 1000))
    if (intents.length === 0) return counts
    const { storeId } = await this.store()
    for (const intent of intents) {
      const result = await this.replay(intent, storeId, now)
      counts[result === "failed" || result === "pending" ? result : "bound"]++
    }
    return counts
  }

  private async replay(intent: PaymentAssociation, storeId: string,
    at: Date): Promise<PaymentAssociation | "pending" | "failed"> {
    if (intent.state !== "creating") return "failed"
    if (intent.storeId !== storeId) {
      // Never replay into another Store: that would create a new Payment there.
      await this.associations.markFailed(intent.id, "store_changed")
      return "failed"
    }
    await this.associations.recordAttempt(intent.id, at)
    return this.submit(intent)
  }

  /**
   * Sends the intent's stored request. 2xx binds, a definitive rejection fails the intent, and any
   * other outcome leaves it `creating` with its key for a later replay.
   */
  private async submit(intent: PaymentAssociation): Promise<PaymentAssociation | "pending" | "failed"> {
    let paymentId: string
    try {
      paymentId = await this.api.createPayment(intent.requestBody, intent.idempotencyKey)
    } catch (error) {
      if (!(error instanceof TlyApiError) || !error.rejected) return "pending"
      if (error.httpStatus === 409) Logger.error(`Payment intent ${intent.id} conflicts with its Idempotency-Key`, LOG_CONTEXT)
      await this.associations.markFailed(intent.id, `rejected_${error.httpStatus}`)
      return "failed"
    }
    const bound = await this.associations.bindPayment(intent.id, paymentId,
      hostedCheckoutUrl(this.options.widgetOrigin, paymentId))
    if (bound.paymentId !== paymentId) {
      Logger.error(`Payment intent ${intent.id} is bound to another Payment than ${paymentId}`, LOG_CONTEXT)
      throw new TypeError("Vendure Payment association conflicts")
    }
    return bound
  }
}

/** Whether a stored body charges this exact source amount. */
function sameSource(requestBody: string, currency: string, raw: string): boolean {
  try {
    const body: unknown = JSON.parse(requestBody)
    const source = isRecord(body) ? body.source_amount : null
    return isRecord(source) && source.kind === "fiat" && source.currency === currency && source.amount_raw === raw
  } catch { return false }
}
