import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { test } from "node:test"
import { hostedCheckoutUrl, isHostedCheckoutUrl } from "../src/hosted-checkout"
import { PublicApiClient, retryAfterSecs, TlyApiError } from "../src/public-api"
import { InvalidSignedEvent, paymentEvent, validateEventPayment, verifyConnectionCheck, verifySignedRequest,
  WebhookUnauthorized } from "../src/signed-webhook"
import { ackHeader, answerBody, connectionCheckAnswer, pluginVersion } from "../src/connection-check"
import { endpointId, paymentId, pendingSecret, release, secret, storeBody } from "./fixtures"

const clientRef = "vd_0123456789abcdefghij"
const view = {
  payment_id: paymentId, order_ref: "order-1", client_ref: clientRef, status: "open", status_version: 1,
  source_amount: { kind: "fiat", currency: "USD", amount_raw: "1250", decimals: 2 },
  created_at: "2026-10-18T00:00:00Z", activated_at: null,
  payment_expires_at: "2026-10-18T01:00:00Z", updated_at: "2026-10-18T00:00:00Z",
}
const client = (transport: (input: string | URL, init?: RequestInit) => Promise<Response>) =>
  new PublicApiClient(release, "fixture-api-key", transport)

test("Hosted URL keeps Payment ID in the fragment on the Widget Origin", () => {
  const url = hostedCheckoutUrl(release.widgetOrigin, paymentId)
  assert.equal(url, "https://pay.example.com/#payment_id=" + paymentId)
  assert.equal(isHostedCheckoutUrl(url, release.widgetOrigin, paymentId), true)
  assert.equal(isHostedCheckoutUrl("https://evil.example/#payment_id=" + paymentId, release.widgetOrigin, paymentId), false)
  assert.throws(() => hostedCheckoutUrl(release.widgetOrigin, "bad"), /Payment ID/)
})

test("Public API reads the Store with readiness and assets and ignores unknown fields", async () => {
  const calls: string[] = []
  const api = client(async (input, init) => {
    calls.push(`${init?.method}:${new URL(String(input)).pathname}`)
    const path = new URL(String(input)).pathname
    if (path === "/v1/store") return Response.json({ ...storeBody({ payments_ready: false, future_field: "ignored",
      payment_assets: [{ symbol: "USDT", name: "Tether", networks: ["tron", "ethereum"], extra: 1 }] }),
      primary_source: { kind: "fiat", ref: "usd", decimals: 2, future_nested: true } })
    if (path === "/v1/payments") return Response.json({ payment_id: paymentId, extra: 1 }, { status: 201 })
    if (path === "/v1/payments/" + paymentId) return Response.json({ ...view, extra: 1,
      source_amount: { ...view.source_amount, future_nested: true } })
    if (path === `/v1/payments/${paymentId}/cancel`) return Response.json({ ...view, status: "cancelled" })
    throw new Error("unexpected path")
  })
  assert.deepEqual(await api.getStore(), { storeId: "s0000000000000000t", displayName: "Store", status: "active",
    sourceKind: "fiat", sourceCurrency: "USD", sourceDecimals: 2, merchantDomain: "example.com", paymentsReady: false,
    paymentAssets: [{ symbol: "USDT", name: "Tether", networks: ["tron", "ethereum"] }] })
  assert.equal(await api.createPayment(JSON.stringify({ order_ref: "order-1" }), "vendure_key"), paymentId)
  assert.equal((await api.getPayment(paymentId)).status, "open")
  assert.equal((await api.cancelPayment(paymentId)).status, "cancelled")
  assert.deepEqual(calls, ["GET:/v1/store", "POST:/v1/payments", "GET:/v1/payments/" + paymentId,
    `POST:/v1/payments/${paymentId}/cancel`])
})

test("Store context requires payments_ready and a strict payment_assets list", async () => {
  for (const overrides of [{ payments_ready: undefined }, { payments_ready: "yes" }, { payment_assets: undefined },
    { payment_assets: [{ symbol: "", name: "x", networks: [] }] }, { payment_assets: [{ symbol: "BTC", name: "Bitcoin", networks: [1] }] },
    { primary_source: { kind: "fiat", ref: "USD" } }]) {
    const body: Record<string, unknown> = storeBody(overrides)
    for (const [key, value] of Object.entries(overrides)) if (value === undefined) delete body[key]
    await assert.rejects(client(async () => Response.json(body)).getStore(),
      (error: unknown) => error instanceof TlyApiError && error.code === "invalid_store_context")
  }
})

test("Public API classifies failures: transient with Retry-After, definitive rejections and limits", async () => {
  const failing = (response: () => Response) => client(async () => response()).getStore()
  await assert.rejects(failing(() => Response.json({ err: "rate_limited" }, { status: 429, headers: { "retry-after": "90" } })),
    (error: unknown) => error instanceof TlyApiError && error.retryable && error.retryAfterSecs === 90
      && error.code === "rate_limited" && !error.rejected)
  await assert.rejects(failing(() => new Response("<html>", { status: 502 })),
    (error: unknown) => error instanceof TlyApiError && error.retryable && error.code === "invalid_response")
  await assert.rejects(failing(() => Response.json({ err: "platform_store_inactive" }, { status: 422 })),
    (error: unknown) => error instanceof TlyApiError && !error.retryable && error.rejected && error.code === "platform_store_inactive")
  await assert.rejects(failing(() => Response.json({ err: "unauthorized" }, { status: 401 })),
    (error: unknown) => error instanceof TlyApiError && !error.retryable && !error.rejected)
  await assert.rejects(client(async () => { throw new Error("ECONNRESET") }).getStore(),
    (error: unknown) => error instanceof TlyApiError && error.retryable && error.code === "upstream_unavailable")
  await assert.rejects(failing(() => new Response("", { status: 302, headers: { location: "https://evil.example" } })),
    (error: unknown) => error instanceof TlyApiError && error.code === "invalid_response")
  let cancelled = false
  await assert.rejects(failing(() => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(release.apiMaxResponseBytes + 1)) },
    cancel() { cancelled = true },
  }), { status: 200 })), (error: unknown) => error instanceof TlyApiError && error.code === "invalid_response")
  assert.equal(cancelled, true)
  await assert.rejects(client(async () => Response.json({ ...view, payment_id: "c" + "z".repeat(20) + "o" }))
    .getPayment(paymentId), /Invalid authoritative Payment response/)
  assert.equal(retryAfterSecs("Wed, 21 Oct 2026 00:01:00 GMT", Date.parse("2026-10-21T00:00:00Z")), 60)
  assert.equal(retryAfterSecs("soon"), null)
})

test("signed Webhook authenticates exact bytes before accepting the event", () => {
  const body = Buffer.from(JSON.stringify({
    schema_version: "1", event_id: "e00000000000000000000v", event_type: "payment.updated",
    occurred_at: "2026-10-18T00:00:00Z", data: {
      payment_id: paymentId, order_ref: "order-1", status: "paid", status_version: 2,
      source_amount: { kind: "fiat", currency: "USD", amount_raw: "1250", decimals: 2 },
      created_at: "2026-10-18T00:00:00Z", payment_expires_at: "2026-10-18T01:00:00Z",
      updated_at: "2026-10-18T00:10:00Z",
    },
  }))
  const timestamp = "1792281600"
  const headers = {
    "content-type": "application/json", "x-tly-webhook-id": "e00000000000000000000v",
    "x-tly-webhook-timestamp": timestamp,
    "x-tly-webhook-signature": "v1=" + createHmac("sha256", secret)
      .update(timestamp + ".").update(body).digest("hex"),
  }
  const verify = (bytes: Buffer, now = Number(timestamp)) => verifySignedRequest(bytes, headers, [secret], now, 300)
  assert.equal(validateEventPayment(paymentEvent(verify(body))).status, "paid")
  assert.throws(() => verify(Buffer.concat([body, Buffer.from(" ")])), (error) =>
    error instanceof WebhookUnauthorized && /signature/.test(error.message))
  assert.throws(() => verify(body, Number(timestamp) + 301), (error) =>
    error instanceof WebhookUnauthorized && /timestamp/.test(error.message))
})

function signedRequest(payload: unknown, key = secret, eventId = "e00000000000000000000v") {
  const body = Buffer.from(typeof payload === "string" ? payload : JSON.stringify(payload))
  const timestamp = "1792281600"
  return { body, timestamp, headers: {
    "content-type": "application/json", "x-tly-webhook-id": eventId, "x-tly-webhook-timestamp": timestamp,
    "x-tly-webhook-signature": "v1=" + createHmac("sha256", key).update(timestamp + ".").update(body).digest("hex"),
  } }
}

test("verification reports the Secret that matched; a verified invalid body is not an authentication failure", () => {
  const event = { schema_version: "1", event_id: "e00000000000000000000v", event_type: "store.updated", data: {} }
  for (const key of [secret, pendingSecret]) {
    const { body, headers, timestamp } = signedRequest(event, key)
    const request = verifySignedRequest(body, headers, [secret, pendingSecret], Number(timestamp), 300)
    assert.equal(request.secret, key)
    assert.equal(request.timestamp, timestamp)
    assert.equal(request.eventType, "store.updated")
  }
  const wrong = signedRequest(event, "whsec_" + "o".repeat(32))
  assert.throws(() => verifySignedRequest(wrong.body, wrong.headers, [secret, pendingSecret], 1792281600, 300),
    WebhookUnauthorized)
  const notJson = signedRequest("not json")
  assert.throws(() => verifySignedRequest(notJson.body, notJson.headers, [secret], 1792281600, 300),
    InvalidSignedEvent)
  const untyped = signedRequest({ ...event, event_type: 7 })
  const request = verifySignedRequest(untyped.body, untyped.headers, [secret], 1792281600, 300)
  assert.equal(request.eventType, null)
  assert.throws(() => paymentEvent(request), InvalidSignedEvent)
})

test("a connection check names the saved Endpoint and is answered with the exact signed facts", () => {
  const ping = { schema_version: "1", event_id: "e00000000000000000000v", event_type: "endpoint.ping",
    occurred_at: "2026-11-15T03:00:05.123456Z", data: { webhook_endpoint_id: endpointId } }
  const verified = (payload: unknown, key = secret) => {
    const { body, headers, timestamp } = signedRequest(payload, key)
    return verifySignedRequest(body, headers, [secret, pendingSecret], Number(timestamp), 300)
  }
  for (const key of [secret, pendingSecret]) {
    const request = verified(ping, key)
    verifyConnectionCheck(request, endpointId)
    const answer = connectionCheckAnswer(request, { pluginVersion: "1.0.0", platformVersion: "3.8.2", gatewayEnabled: true })
    const expected = JSON.stringify({ event_id: ping.event_id, platform: "vendure", plugin_version: "1.0.0",
      platform_version: "3.8.2", gateway_enabled: true })
    assert.equal(answer.status, 200)
    assert.equal(answer.body?.toString("utf8"), expected)
    assert.equal(answer.headers?.["Content-Type"], "application/json")
    assert.equal(answer.headers?.["Content-Length"], String(Buffer.byteLength(expected)))
    assert.equal(answer.headers?.["X-TLY-Webhook-Ack"], "v1=" + createHmac("sha256", key)
      .update(`1792281600.${ping.event_id}.${expected}`).digest("hex"))
  }
  const { occurred_at: _occurredAt, ...noTime } = ping
  for (const [payload, stored] of [[ping, "w1111111111111111e"], [ping, ""], [noTime, endpointId],
    [{ ...ping, event_id: "e11111111111111111111v" }, endpointId], [{ ...ping, data: {} }, endpointId]] as const) {
    assert.throws(() => verifyConnectionCheck(verified(payload), stored), InvalidSignedEvent)
  }
})

test("the acknowledgment matches the vector shared with Core and the answer reports this package", () => {
  const eventId = "e0123456789abcdefghijv"
  const body = JSON.stringify({ event_id: eventId, platform: "woocommerce", plugin_version: "1.0.0",
    platform_version: "9.4.2", gateway_enabled: true })
  assert.equal(ackHeader("whsec_connection_check_vector_000000000000", "1789430400", eventId, body),
    "v1=784f1b6cb3ad8db1290c71efeb0a96d43c25dd27815899cb642c0d6657597571")
  assert.equal(answerBody(eventId, { pluginVersion: "1.0.0", platformVersion: "3.8.2", gatewayEnabled: false }),
    `{"event_id":"${eventId}","platform":"vendure","plugin_version":"1.0.0","platform_version":"3.8.2","gateway_enabled":false}`)
  assert.equal(pluginVersion(), (require("../package.json") as { version: string }).version)
})
