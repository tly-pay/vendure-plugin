import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { test } from "node:test"
import { VENDURE_VERSION } from "@vendure/core"
import type { Response } from "express"
import { TlyPayController } from "../src/api"
import { Connection } from "../src/connection"
import { WebhookAnswer } from "../src/connection-check"
import { HANDLER_CODE, TlyPayService } from "../src/service"
import { clientRef, endpointId, memoryStore, paymentId, pendingSecret, release, secret, storeA } from "./fixtures"

const eventId = "e00000000000000000000v"
const pluginVersion = (require("../package.json") as { version: string }).version
const connection = {
  apiOrigin: release.apiOrigin, apiKey: "tly_live_" + "a".repeat(32), endpointId, webhookSecret: secret,
  pendingWebhookSecret: pendingSecret, webhookUrl: "https://shop.example.com/tly-pay/webhook", storeId: storeA,
  sourceKind: "fiat", sourceCurrency: "USD", sourceDecimals: 2, ready: true,
} as Connection

function signed(payload: unknown, key = secret, timestamp = Math.floor(Date.now() / 1000)) {
  const body = Buffer.from(typeof payload === "string" ? payload : JSON.stringify(payload))
  return { body, timestamp: String(timestamp), headers: {
    "content-type": "application/json", "x-tly-webhook-id": eventId, "x-tly-webhook-timestamp": String(timestamp),
    "x-tly-webhook-signature": "v1=" + createHmac("sha256", key).update(`${timestamp}.`).update(body).digest("hex"),
  } }
}

const ping = (endpoint = endpointId) => ({ schema_version: "1", event_id: eventId, event_type: "endpoint.ping",
  occurred_at: "2026-11-15T03:00:05.123456Z", data: { webhook_endpoint_id: endpoint } })

/** The plugin service with in-memory collaborators; only what the Webhook path uses is present. */
async function service() {
  const methods = [{ enabled: true, handler: { code: "other" } }, { enabled: true, handler: { code: HANDLER_CODE } }]
  const stored: unknown[] = []
  const queued: unknown[] = []
  const state = { connection: connection as Connection | null }
  const associations = memoryStore()
  const intent = await associations.reserve({ channelToken: "channel_1", orderCode: "order-1", paymentMethodCode: "tly-pay",
    attemptNo: 1, storeId: storeA, idempotencyKey: "vendure_key", requestHash: "0".repeat(64),
    requestBody: JSON.stringify({ order_ref: "order-1", client_ref: clientRef,
      source_amount: { kind: "fiat", currency: "USD", amount_raw: "1250" } }) })
  await associations.bindPayment(intent.id, paymentId, `${release.widgetOrigin}/#payment_id=${paymentId}`)
  const target = Object.assign(Object.create(TlyPayService.prototype), {
    packaged: release,
    connections: { get: async () => state.connection },
    connection: { getRepository: (_ctx: unknown, _entity: unknown) => ({
      find: async ({ where }: { where: { enabled: boolean } }) => methods.filter((method) => method.enabled === where.enabled),
    }) },
    siteSettings: { get: async () => "standard" },
    clientRefs: { get: async () => clientRef },
    associations,
    inbox: { store: async (event: unknown) => { stored.push(event); return "stored" } },
    queue: { add: async (job: unknown) => { queued.push(job) } },
  }) as TlyPayService
  const deliver = (request: ReturnType<typeof signed>) => target.webhook(request.body, request.headers)
  return { target, methods, stored, queued, state, deliver }
}

test("a connection check is answered 200 with the exact facts, signed with the verifying Secret", async () => {
  const { methods, stored, queued, deliver } = await service()
  for (const key of [secret, pendingSecret]) {
    const request = signed(ping(), key)
    const answer = await deliver(request)
    const expected = JSON.stringify({ event_id: eventId, platform: "vendure", plugin_version: pluginVersion,
      platform_version: VENDURE_VERSION, gateway_enabled: true })
    assert.equal(answer.status, 200)
    assert.equal(answer.body?.toString("utf8"), expected)
    assert.equal(answer.headers?.["X-TLY-Webhook-Ack"], "v1=" + createHmac("sha256", key)
      .update(`${request.timestamp}.${eventId}.${expected}`).digest("hex"))
  }
  // gateway_enabled is the native switch: an enabled PaymentMethod with the TLY Pay handler.
  methods[1]!.enabled = false
  const off = await deliver(signed(ping()))
  assert.equal(JSON.parse(off.body!.toString("utf8")).gateway_enabled, false)
  // A check is not an event: nothing is stored or queued.
  assert.deepEqual([stored, queued], [[], []])
})

test("the connection check keeps every request check first", async () => {
  const { stored, state, deliver } = await service()
  assert.deepEqual(await deliver(signed(ping(), "whsec_" + "o".repeat(32))), { status: 401 })
  assert.deepEqual(await deliver(signed(ping(), secret, Math.floor(Date.now() / 1000) - 301)), { status: 401 })
  assert.deepEqual(await deliver(signed(ping("w1111111111111111e"))), { status: 400 })
  const { occurred_at: _occurredAt, ...noTime } = ping()
  assert.deepEqual(await deliver(signed(noTime)), { status: 400 })
  state.connection = null
  assert.deepEqual(await deliver(signed(ping())), { status: 503 })
  assert.deepEqual(stored, [])
})

test("an unknown signed event type is acknowledged and ignored; a verified invalid body is a permanent 400", async () => {
  const { stored, queued, deliver } = await service()
  for (const type of ["checkout.updated", "store.updated"]) {
    assert.deepEqual(await deliver(signed({ schema_version: "1", event_id: eventId, event_type: type, data: {} })),
      { status: 204 })
  }
  assert.deepEqual(await deliver(signed({ schema_version: "1", event_id: eventId, event_type: "store.updated" },
    "whsec_" + "o".repeat(32))), { status: 401 })
  assert.deepEqual(await deliver(signed("not json")), { status: 400 })
  assert.deepEqual(await deliver(signed({ schema_version: "1", event_id: eventId, data: {} })), { status: 400 })
  assert.deepEqual([stored, queued], [[], []])
})

test("a Payment Event of a known Payment is still stored and queued", async () => {
  const { stored, queued, deliver } = await service()
  const answer = await deliver(signed({ schema_version: "1", event_id: eventId, event_type: "payment.updated",
    occurred_at: "2026-11-16T00:05:00Z", data: { payment_id: paymentId, order_ref: "order-1", client_ref: clientRef,
      status: "paid", status_version: 2, source_amount: { kind: "fiat", currency: "USD", amount_raw: "1250", decimals: 2 },
      created_at: "2026-11-16T00:00:00Z", payment_expires_at: "2026-11-16T00:16:00Z",
      updated_at: "2026-11-16T00:05:00Z" } }))
  assert.deepEqual(answer, { status: 204 })
  assert.equal(stored.length, 1)
  assert.deepEqual(queued, [{ paymentId }])
})

test("the Webhook route writes the answer's headers and exact bytes", async () => {
  const answers: WebhookAnswer[] = [
    { status: 200, headers: { "Content-Type": "application/json", "X-TLY-Webhook-Ack": "v1=" + "a".repeat(64) },
      body: Buffer.from("{\"event_id\":\"e00000000000000000000v\"}") },
    { status: 204 },
  ]
  const controller = new TlyPayController({ webhook: async () => answers.shift()! } as unknown as TlyPayService)
  const write = async () => {
    const output = { code: 0, headers: {} as Record<string, string>, body: undefined as unknown }
    const res = {
      setHeader(name: string, value: string) { output.headers[name] = value; return this },
      status(code: number) { output.code = code; return this },
      end(body?: unknown) { output.body = body; return this },
    } as unknown as Response
    await controller.webhook({ tlyPayRawBody: Buffer.from("{}"), headers: { "content-type": "application/json" } } as never, res)
    return output
  }
  const check = await write()
  assert.equal(check.code, 200)
  assert.equal((check.body as Buffer).toString("utf8"), "{\"event_id\":\"e00000000000000000000v\"}")
  assert.equal(check.headers["X-TLY-Webhook-Ack"], "v1=" + "a".repeat(64))
  assert.equal(check.headers["Content-Type"], "application/json")
  const ignored = await write()
  assert.deepEqual([ignored.code, ignored.body, ignored.headers], [204, undefined, {}])
})
