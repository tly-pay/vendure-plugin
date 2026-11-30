import { hasFields, isRecord, parsePaymentAssets, PaymentView, requirePaymentId, STORE_ID, StoreContext,
  validatePaymentView, WEBHOOK_ENDPOINT_ID } from "./contracts"
import { ReleaseConfig } from "./release-config"

/** Platform id of this plugin in the platform connection registry. */
export const PLATFORM = "vendure"

/** 4xx responses that do not settle a request: authorization may return, the rest are transient. */
const AMBIGUOUS_STATUSES = new Set([401, 403, 408, 425, 429])
const RETRYABLE_STATUSES = new Set([408, 425, 429])
const ERR_CODE = /^[a-z0-9_]{1,64}$/

/**
 * A failed Public API request with a stable, non-sensitive code. `retryable` marks transient
 * failures (network, timeout, 408, 425, 429, 5xx) that must not withdraw checkout; `retryAfterSecs`
 * is the server's announced wait, when any.
 */
export class TlyApiError extends Error {
  constructor(readonly code: string, readonly retryable: boolean, readonly httpStatus: number | null = null,
    readonly retryAfterSecs: number | null = null) {
    super(`TLY Pay request failed: ${code}`)
  }

  /** TLY Pay definitively rejected the request; replaying the same request cannot succeed. */
  get rejected(): boolean {
    return this.httpStatus !== null && this.httpStatus >= 400 && this.httpStatus < 500
      && !AMBIGUOUS_STATUSES.has(this.httpStatus)
  }
}

/** Credentials of `POST /v1/plugins/vendure/exchange`. */
export type ExchangedCredentials = {
  apiKey: string
  endpointId: string
  webhookSecret: string
  pendingWebhookSecret: string
}

export type WebhookSecrets = { webhookSecret: string; pendingWebhookSecret: string }

type Transport = (input: string | URL, init?: RequestInit) => Promise<Response>

/** Reads `Retry-After` as delay seconds or an HTTP-date; unparseable values are ignored. */
export function retryAfterSecs(header: string | null, nowMs: number = Date.now()): number | null {
  if (header === null || header.trim() === "") return null
  const value = header.trim()
  if (/^[0-9]{1,9}$/.test(value)) return Number(value)
  const at = Date.parse(value)
  return Number.isNaN(at) ? null : Math.max(0, Math.ceil((at - nowMs) / 1000))
}

export class PublicApiClient {
  constructor(private readonly release: Pick<ReleaseConfig, "apiOrigin" | "apiTimeoutSecs" | "apiMaxResponseBytes">,
    private readonly apiKey: string, private readonly transport: Transport = fetch) {}

  async exchangeConnection(code: string, codeVerifier: string, redirectUri: string,
    existingApiKey: string): Promise<ExchangedCredentials> {
    const value = await this.request("POST", `/v1/plugins/${PLATFORM}/exchange`, JSON.stringify({
      code, code_verifier: codeVerifier, redirect_uri: redirectUri, existing_api_key: existingApiKey,
    }), undefined, false)
    if (!hasFields(value, ["api_key", "webhook_endpoint_id", "webhook_secret", "pending_webhook_secret"])
      || typeof value.api_key !== "string" || typeof value.webhook_endpoint_id !== "string"
      || typeof value.webhook_secret !== "string" || typeof value.pending_webhook_secret !== "string") {
      throw new TlyApiError("invalid_response", false)
    }
    return { apiKey: value.api_key, endpointId: value.webhook_endpoint_id, webhookSecret: value.webhook_secret,
      pendingWebhookSecret: value.pending_webhook_secret }
  }

  /** Reads the Store bound to the API Key; status, source and currency checks belong to the caller. */
  async getStore(): Promise<StoreContext> {
    const value = await this.request("GET", "/v1/store")
    const assets = isRecord(value) ? parsePaymentAssets(value.payment_assets) : null
    if (!hasFields(value, ["store_id", "display_name", "primary_source", "merchant_site_registrable_domain",
      "status", "payments_ready", "payment_assets"])
      || typeof value.store_id !== "string" || !STORE_ID.test(value.store_id)
      || typeof value.display_name !== "string" || typeof value.status !== "string"
      || typeof value.payments_ready !== "boolean" || assets === null
      || value.merchant_site_registrable_domain !== null && typeof value.merchant_site_registrable_domain !== "string"
      || !hasFields(value.primary_source, ["kind", "ref", "decimals"])
      || typeof value.primary_source.kind !== "string" || typeof value.primary_source.ref !== "string"
      || !Number.isInteger(value.primary_source.decimals) || (value.primary_source.decimals as number) < 0
      || (value.primary_source.decimals as number) > 18) {
      throw new TlyApiError("invalid_store_context", false)
    }
    return {
      storeId: value.store_id,
      displayName: value.display_name,
      status: value.status,
      sourceKind: value.primary_source.kind,
      sourceCurrency: value.primary_source.ref.toUpperCase(),
      sourceDecimals: value.primary_source.decimals as number,
      merchantDomain: typeof value.merchant_site_registrable_domain === "string"
        ? value.merchant_site_registrable_domain.toLowerCase().replace(/\.$/, "") : "",
      paymentsReady: value.payments_ready,
      paymentAssets: assets,
    }
  }

  /** Verifies that an Endpoint and one of its Secrets belong to the API Key's Store. */
  async verifyEndpointSecret(endpointId: string, secret: string): Promise<{ secretKind: string; status: string }> {
    if (!WEBHOOK_ENDPOINT_ID.test(endpointId)) throw new TlyApiError("invalid_webhook_endpoint_id", false)
    const value = await this.request("POST", `/v1/webhook-endpoints/${endpointId}/verify`, JSON.stringify({ secret }))
    if (!hasFields(value, ["resource_id", "secret_kind", "status"]) || value.resource_id !== endpointId
      || typeof value.secret_kind !== "string" || typeof value.status !== "string") {
      throw new TlyApiError("invalid_webhook_binding", false)
    }
    return { secretKind: value.secret_kind, status: value.status }
  }

  /** Synchronizes the signing Secrets, or acknowledges that they are saved locally. */
  async synchronizeConnection(endpointId: string, webhookUrl: string, secret: string,
    acknowledge: boolean): Promise<WebhookSecrets> {
    const value = await this.request("POST", `/v1/plugins/${PLATFORM}/connection`, JSON.stringify({
      webhook_endpoint_id: endpointId, webhook_url: webhookUrl, secret, acknowledge,
    }))
    if (!hasFields(value, ["webhook_secret", "pending_webhook_secret"]) || typeof value.webhook_secret !== "string"
      || value.webhook_secret === "" || typeof value.pending_webhook_secret !== "string") {
      throw new TlyApiError("invalid_webhook_response", false)
    }
    return { webhookSecret: value.webhook_secret, pendingWebhookSecret: value.pending_webhook_secret }
  }

  /** Sends the exact stored create body; a replay with the same key and body returns the same Payment. */
  async createPayment(requestBody: string, key: string): Promise<string> {
    if (typeof requestBody !== "string" || requestBody === "" || !/^[\x21-\x7e]{1,255}$/.test(key)) {
      throw new TypeError("Invalid Vendure Payment creation request")
    }
    const value = await this.request("POST", "/v1/payments", requestBody, key)
    if (!hasFields(value, ["payment_id"]) || typeof value.payment_id !== "string") {
      throw new TypeError("Invalid Payment creation response")
    }
    return requirePaymentId(value.payment_id)
  }

  async getPayment(paymentId: string): Promise<PaymentView> {
    const id = requirePaymentId(paymentId)
    return validatePaymentView(await this.request("GET", `/v1/payments/${id}`), id)
  }

  async cancelPayment(paymentId: string): Promise<PaymentView> {
    const id = requirePaymentId(paymentId)
    const view = validatePaymentView(await this.request("POST", `/v1/payments/${id}/cancel`), id)
    if (view.status !== "cancelled" && view.status !== "expired") {
      throw new TypeError("Payment cancellation was not confirmed")
    }
    return view
  }

  private async request(method: "GET" | "POST", path: string, body?: string, idempotencyKey?: string,
    authenticated = true): Promise<unknown> {
    if (authenticated && !/^[\x21-\x7e]{1,255}$/.test(this.apiKey)) throw new TlyApiError("api_key_required", false)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.release.apiTimeoutSecs * 1000)
    try {
      const headers: Record<string, string> = { Accept: "application/json" }
      if (authenticated) headers.Authorization = `Bearer ${this.apiKey}`
      if (body !== undefined) headers["Content-Type"] = "application/json"
      if (idempotencyKey !== undefined) headers["Idempotency-Key"] = idempotencyKey
      let response: Response
      try {
        response = await this.transport(this.release.apiOrigin + path, {
          method, headers, body, redirect: "manual", signal: controller.signal,
        })
      } catch {
        throw new TlyApiError("upstream_unavailable", true)
      }
      const status = response.status
      const retryable = RETRYABLE_STATUSES.has(status) || status >= 500
      const retryAfter = retryable ? retryAfterSecs(response.headers.get("retry-after")) : null
      let value: unknown
      try { value = await this.readJson(response) } catch (error) {
        if (error instanceof TlyApiError) throw error
        throw new TlyApiError("invalid_response", retryable, status, retryAfter)
      }
      if (status < 200 || status >= 300) {
        const code = isRecord(value) && typeof value.err === "string" && ERR_CODE.test(value.err)
          ? value.err : "request_failed"
        throw new TlyApiError(code, retryable, status, retryAfter)
      }
      return value
    } finally { clearTimeout(timer) }
  }

  /** Reads at most the packaged response limit and decodes strict UTF-8 JSON. */
  private async readJson(response: Response): Promise<unknown> {
    const limit = this.release.apiMaxResponseBytes
    const length = response.headers.get("content-length")
    if (response.body === null || length !== null && /^\d+$/.test(length) && Number(length) > limit) {
      throw new TlyApiError("invalid_response", false, response.status)
    }
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      while (true) {
        let part: ReadableStreamReadResult<Uint8Array>
        try { part = await reader.read() } catch { throw new TlyApiError("upstream_unavailable", true) }
        if (part.done) break
        size += part.value.byteLength
        if (size > limit) {
          await reader.cancel()
          throw new TlyApiError("invalid_response", false, response.status)
        }
        chunks.push(part.value)
      }
    } finally {
      reader.releaseLock()
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)))
  }
}
