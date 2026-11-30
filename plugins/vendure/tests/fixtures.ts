import { createHmac } from "node:crypto"
import { AssociationInput, AssociationStore, PaymentAssociation } from "../src/creation-service"
import { PublicApiClient } from "../src/public-api"
import { RecordName, RecordStore, SealedRecords, StoredRecord } from "../src/records"
import { ReleaseConfig } from "../src/release-config"
import { SecretBox } from "../src/secret-box"
import { paymentEvent, verifySignedRequest } from "../src/signed-webhook"

export const secret = "whsec_" + "s".repeat(32)
export const pendingSecret = "whsec_" + "p".repeat(32)
export const clientRef = "vd_0123456789abcdefghij"
export const paymentId = "c0123456789abcdefghijo"
export const endpointId = "w0123456789abcdefe"
export const storeA = "s0000000000000000t"
export const storeB = "s1111111111111111t"
export const secretKey = "k".repeat(32)

/** Acceptance-shaped release constants with example Origins for both sites. */
export const release: ReleaseConfig = {
  consoleOrigin: "https://app.example.com", apiOrigin: "https://api.example.com", widgetOrigin: "https://pay.example.com",
  testConsoleOrigin: "https://app.test.example.com", testApiOrigin: "https://api.test.example.com",
  testWidgetOrigin: "https://pay.test.example.com",
  connectionTtlSecs: 300, paymentRecoveryDelaySecs: 120, widgetActionTimeoutSecs: 15, apiTimeoutSecs: 1,
  apiMaxResponseBytes: 4096, webhookToleranceSecs: 300, recoveryBatchSize: 10,
}

export function storeBody(overrides: Record<string, unknown> = {}) {
  return {
    store_id: storeA, display_name: "Store", primary_source: { kind: "fiat", ref: "USD", decimals: 2 },
    merchant_site_registrable_domain: "example.com", status: "active", payments_ready: true,
    payment_assets: [{ symbol: "USDT", name: "Tether", networks: ["tron"] }], ...overrides,
  }
}

/** In-memory record table with the same compare-and-set rule as the TypeORM store. */
export function memoryRecords(): RecordStore & { rows: Map<RecordName, StoredRecord> } {
  const rows = new Map<RecordName, StoredRecord>()
  return {
    rows,
    async get(name) { return rows.get(name) ?? null },
    async put(name, value, expected) {
      const row = rows.get(name)
      if (expected === null ? row !== undefined : row?.revision !== expected) return false
      rows.set(name, { value, revision: (expected ?? 0) + 1 })
      return true
    },
    async delete(name) { rows.delete(name) },
  }
}

export function sealed(store: RecordStore = memoryRecords(), key = secretKey): SealedRecords {
  return new SealedRecords(store, new SecretBox(key))
}

/** In-memory AssociationStore following the documented contract. */
export function memoryStore(batchSize = 10): AssociationStore & { rows: PaymentAssociation[] } {
  const rows: PaymentAssociation[] = []
  let clock = 0
  const find = (id: string) => rows.find((row) => row.id === id)!
  return {
    rows,
    async reserve(input: AssociationInput) {
      const existing = rows.find((row) => row.requestHash === input.requestHash)
      if (existing !== undefined) return existing
      const row: PaymentAssociation = { ...input, id: `assoc_${rows.length + 1}`, state: "creating", err: null,
        createdAt: new Date(Date.UTC(2026, 9, 19, 0, 0, clock++)), lastAttemptAt: null, paymentId: null, hostedUrl: null,
        status: null, statusVersion: 0 }
      rows.push(row)
      return row
    },
    async bindPayment(id, value, hostedUrl) {
      const row = find(id)
      if (row.paymentId === null || row.paymentId === value) Object.assign(row, { paymentId: value, hostedUrl, state: "bound" })
      return { ...row }
    },
    async markFailed(id, err) {
      const row = find(id)
      if (row.state === "creating") Object.assign(row, { state: "failed", err })
    },
    async recordAttempt(id, at) {
      const row = find(id)
      if (row.state === "creating") row.lastAttemptAt = at
    },
    async recordAuthority(id, view) {
      const row = find(id)
      if (view.statusVersion > row.statusVersion) Object.assign(row, { status: view.status, statusVersion: view.statusVersion })
      return { ...row }
    },
    async findByPaymentId(value) { return rows.find((row) => row.paymentId === value) ?? null },
    async findOrderIntents(channelToken, orderCode) {
      return rows.filter((row) => row.channelToken === channelToken && row.orderCode === orderCode).reverse()
    },
    async findCreatingIntents(orderCode) {
      return rows.filter((row) => row.state === "creating" && row.orderCode === orderCode).reverse()
    },
    async findRecoverable(createdBefore) {
      const attempted = (row: PaymentAssociation) => row.lastAttemptAt?.getTime() ?? -Infinity
      return rows.filter((row) => row.state === "creating" && row.createdAt < createdBefore)
        .sort((a, b) => attempted(a) - attempted(b) || a.createdAt.getTime() - b.createdAt.getTime())
        .slice(0, batchSize)
    },
  }
}

export type Step = "ok" | "lose" | number | { status: number; headers?: Record<string, string>; body?: unknown }

/**
 * Fake Core keeping Payments by Store and Idempotency-Key like `create_in_tx`: the same key and body
 * return the same Payment, the same key with another body is a 409 conflict. It also answers the
 * connection routes.
 */
export function fakeCore() {
  const core = {
    storeId: storeA,
    store: storeBody() as Record<string, unknown>,
    payments: new Map<string, { body: string; paymentId: string; status: string; version: number }>(),
    posts: [] as { key: string; body: string }[],
    calls: [] as string[],
    /** Origin of every request, so a test can tell which site was called. */
    origins: [] as string[],
    /** Next POST /v1/payments outcomes: `lose` stores the Payment and hangs until the client times out. */
    plan: [] as Step[],
    /** Next outcomes of any other route, by path. */
    routes: new Map<string, Step[]>(),
    secrets: { active: secret, pending: "" },
    acks: [] as { secret: string; acknowledge: boolean }[],
    exchanges: [] as Record<string, unknown>[],
  }
  const respond = (step: Step | undefined): Response | null => {
    if (step === undefined || step === "ok") return null
    if (typeof step === "number") return Response.json({ err: "upstream_failed" }, { status: step })
    if (typeof step === "object") return Response.json(step.body ?? { err: "x" }, { status: step.status, headers: step.headers })
    return null
  }
  const transport = async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    const path = url.pathname
    core.calls.push(`${init?.method ?? "GET"} ${path}`)
    core.origins.push(url.origin)
    const planned = respond(core.routes.get(path)?.shift())
    if (planned !== null) return planned
    const body = init?.body === undefined ? null : JSON.parse(String(init.body))
    if (path === "/v1/store") return Response.json({ ...core.store, store_id: core.storeId })
    if (path === "/v1/plugins/vendure/exchange") {
      core.exchanges.push(body)
      return Response.json({ api_key: "tly_live_" + "a".repeat(32), webhook_endpoint_id: endpointId,
        webhook_secret: core.secrets.active, pending_webhook_secret: core.secrets.pending })
    }
    if (path === `/v1/webhook-endpoints/${endpointId}/verify`) {
      const kind = body.secret === core.secrets.active ? "active" : body.secret === core.secrets.pending ? "pending" : null
      if (kind === null) return Response.json({ err: "webhook_secret_invalid" }, { status: 422 })
      return Response.json({ resource_id: endpointId, secret_kind: kind, status: "active" })
    }
    if (path === "/v1/plugins/vendure/connection") {
      core.acks.push({ secret: body.secret, acknowledge: body.acknowledge })
      return Response.json({ webhook_secret: core.secrets.active, pending_webhook_secret: core.secrets.pending })
    }
    if (path === "/v1/payments") {
      const key = new Headers(init?.headers).get("Idempotency-Key")!
      const raw = String(init?.body)
      core.posts.push({ key, body: raw })
      const step = core.plan.shift() ?? "ok"
      const failure = respond(step === "lose" ? undefined : step)
      if (failure !== null) return failure
      const id = `${core.storeId}:${key}`
      const existing = core.payments.get(id)
      if (existing !== undefined && existing.body !== raw) return Response.json({}, { status: 409 })
      const created = existing ?? { body: raw, status: "open", version: 1,
        paymentId: core.payments.size === 0 ? paymentId : `c${"y".repeat(19)}${core.payments.size}o` }
      core.payments.set(id, created)
      if (step === "lose") {
        return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("timeout"))))
      }
      return Response.json({ payment_id: created.paymentId })
    }
    const id = path.split("/")[3]
    const payment = [...core.payments.values()].find((value) => value.paymentId === id)
    if (payment === undefined) return Response.json({ err: "not_found" }, { status: 404 })
    const request = JSON.parse(payment.body)
    return Response.json({ payment_id: id, order_ref: request.order_ref, client_ref: request.client_ref,
      status: payment.status, status_version: payment.version, source_amount: { ...request.source_amount, decimals: 2 },
      created_at: "2026-10-19T00:00:00Z", activated_at: null, payment_expires_at: "2026-10-19T01:00:00Z",
      updated_at: "2026-10-19T00:00:00Z" })
  }
  return { core, transport, api: (apiKey = "tly_live_" + "a".repeat(32), config: ReleaseConfig = release) =>
    new PublicApiClient(config, apiKey, transport) }
}

export function signedEvent(payload: Record<string, unknown> = {}, id = paymentId) {
  const body = Buffer.from(JSON.stringify({ schema_version: "1", event_id: "e00000000000000000000v",
    event_type: "payment.updated", occurred_at: "2026-10-19T00:00:00Z", data: {
      payment_id: id, order_ref: "order-1", client_ref: clientRef, status: "open", status_version: 1,
      source_amount: { kind: "fiat", currency: "USD", amount_raw: "1250", decimals: 2 },
      created_at: "2026-10-19T00:00:00Z", payment_expires_at: "2026-10-19T01:00:00Z",
      updated_at: "2026-10-19T00:00:00Z", ...payload } }))
  const timestamp = 1792281600
  return paymentEvent(verifySignedRequest(body, { "content-type": "application/json",
    "x-tly-webhook-id": "e00000000000000000000v", "x-tly-webhook-timestamp": String(timestamp),
    "x-tly-webhook-signature": "v1=" + createHmac("sha256", secret).update(`${timestamp}.`).update(body).digest("hex") },
  [secret], timestamp, 300))
}
