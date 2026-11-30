import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { test } from "node:test"
import { CLIENT_REF, generateClientRef, validatePaymentView } from "../src/contracts"
import { EventRecovery, PaymentAssociation } from "../src/creation-service"
import { decideOwnership } from "../src/ownership"
import { paymentEvent, validateEventPayment, verifySignedRequest } from "../src/signed-webhook"

const secret = "whsec_" + "s".repeat(32)
const ours = "vd_0123456789abcdefghij"
const paymentId = "c0123456789abcdefghijo"
const timestamp = 1792281600
const data = {
  payment_id: paymentId, order_ref: "order-1", client_ref: ours, status: "paid", status_version: 2,
  source_amount: { kind: "fiat", currency: "USD", amount_raw: "1250", decimals: 2 },
  created_at: "2026-10-18T00:00:00Z", payment_expires_at: "2026-10-18T01:00:00Z",
  updated_at: "2026-10-18T00:10:00Z",
}

function signed(payload: Record<string, unknown>) {
  const body = Buffer.from(JSON.stringify({ schema_version: "1", event_id: "e00000000000000000000v",
    event_type: "payment.updated", occurred_at: "2026-10-18T00:00:00Z", ...payload }))
  const headers = {
    "content-type": "application/json", "x-tly-webhook-id": "e00000000000000000000v",
    "x-tly-webhook-timestamp": String(timestamp),
    "x-tly-webhook-signature": "v1=" + createHmac("sha256", secret)
      .update(`${timestamp}.`).update(body).digest("hex"),
  }
  return paymentEvent(verifySignedRequest(body, headers, [secret], timestamp, 300))
}

const association = { id: "assoc_1", paymentId } as PaymentAssociation
function lookup(known: boolean, recovery: EventRecovery) {
  const calls: string[] = []
  return {
    calls,
    async findByPaymentId(id: string) { calls.push(`payment:${id}`); return known ? association : null },
    async recoverForEvent(code: string, id: string) { calls.push(`recover:${code}:${id}`); return recovery },
  }
}
const bound: EventRecovery = { outcome: "bound", association }
const payment = { occurredAt: "2026-10-18T00:00:00Z", orderRef: "order-1", status: "paid", sourceCurrency: "USD",
  sourceAmountRaw: "1250", sourceDecimals: 2, createdAt: data.created_at, paymentExpiresAt: data.payment_expires_at,
  updatedAt: data.updated_at }

test("verified events and Payments ignore unknown fields but keep required fields strict", () => {
  const event = signed({ future_envelope: true,
    data: { ...data, future_field: { nested: 1 }, source_amount: { ...data.source_amount, extra: "x" } } })
  assert.equal(event.clientRef, ours)
  assert.equal(validateEventPayment(event).status, "paid")
  const { client_ref: _omitted, ...legacy } = data
  assert.equal(signed({ data: legacy }).clientRef, null)
  assert.equal(signed({ data: { ...data, client_ref: null } }).clientRef, null)
  const { updated_at: _missing, ...incomplete } = data
  assert.throws(() => validateEventPayment(signed({ data: incomplete })), /Invalid signed Payment fields/)
  const { status_version: _version, ...unversioned } = data
  assert.throws(() => signed({ data: unversioned }), /Invalid signed Payment Event/)
  assert.throws(() => signed({ data: { ...data, client_ref: 7 } }), /Invalid signed Payment Event/)
  const view = { payment_id: paymentId, order_ref: "order-1", status: "open", status_version: 1,
    source_amount: { kind: "fiat", currency: "USD", amount_raw: "1250", decimals: 2, extra: 1 },
    created_at: "2026-10-18T00:00:00Z", activated_at: null, payment_expires_at: "2026-10-18T01:00:00Z",
    updated_at: "2026-10-18T00:00:00Z", future_field: "x" }
  assert.equal(validatePaymentView(view, paymentId).clientRef, null)
  assert.equal(validatePaymentView({ ...view, client_ref: ours }, paymentId).clientRef, ours)
  const { activated_at: _activated, ...partial } = view
  assert.throws(() => validatePaymentView(partial, paymentId), /Invalid authoritative Payment response/)
})

test("ownership ignores other installations and routes this installation's Payments", async () => {
  const foreign = lookup(true, bound)
  assert.deepEqual(await decideOwnership(signed({ data: { ...data, client_ref: "wc_0123456789abcdefghij" } }),
    ours, foreign, foreign), { action: "ignore", httpStatus: 204, reason: "foreign" })
  assert.deepEqual(foreign.calls, [])

  const known = lookup(true, bound)
  assert.deepEqual(await decideOwnership(signed({ data }), ours, known, known), { action: "process", association, payment })
  assert.deepEqual(known.calls, [`payment:${paymentId}`])
  const replayed = lookup(false, bound)
  assert.deepEqual(await decideOwnership(signed({ data }), ours, replayed, replayed), { action: "process", association, payment })
  assert.deepEqual(replayed.calls, [`payment:${paymentId}`, `recover:order-1:${paymentId}`])
  const pending = lookup(false, { outcome: "pending" })
  assert.deepEqual(await decideOwnership(signed({ data }), ours, pending, pending), { action: "retry", httpStatus: 503 })
  const none = lookup(false, { outcome: "none" })
  assert.deepEqual(await decideOwnership(signed({ data }), ours, none, none),
    { action: "ignore", httpStatus: 204, reason: "no_intent" })
  const noOrder = lookup(false, bound)
  assert.deepEqual(await decideOwnership(signed({ data: { ...data, order_ref: null } }), ours, noOrder, noOrder),
    { action: "ignore", httpStatus: 204, reason: "no_intent" })
  assert.deepEqual(noOrder.calls, [`payment:${paymentId}`])

  const { client_ref: _omitted, ...legacy } = data
  for (const payload of [legacy, { ...data, client_ref: null }]) {
    const knownLegacy = lookup(true, bound)
    assert.deepEqual(await decideOwnership(signed({ data: payload }), ours, knownLegacy, knownLegacy),
      { action: "process", association, payment })
    const unknown = lookup(false, bound)
    assert.deepEqual(await decideOwnership(signed({ data: payload }), ours, unknown, unknown),
      { action: "ignore", httpStatus: 204, reason: "unknown_payment" })
    assert.deepEqual(unknown.calls, [`payment:${paymentId}`])
  }
})

test("Payment fields decide nothing before ownership and reject only a known Payment's invalid event", async () => {
  const crypto = { kind: "crypto", pricing_ref: "pr_fixture", amount_raw: "1250", decimals: 6 }
  const foreign = lookup(true, bound)
  assert.deepEqual(await decideOwnership(signed({ data: { ...data, client_ref: "wc_0123456789abcdefghij",
    source_amount: crypto } }), ours, foreign, foreign), { action: "ignore", httpStatus: 204, reason: "foreign" })
  assert.deepEqual(foreign.calls, [])
  const { client_ref: _omitted, ...legacy } = data
  const unknown = lookup(false, bound)
  assert.deepEqual(await decideOwnership(signed({ data: { ...legacy, source_amount: crypto, status: 7 } }), ours,
    unknown, unknown), { action: "ignore", httpStatus: 204, reason: "unknown_payment" })

  for (const invalid of [{ source_amount: crypto }, { status: "settled" }, { order_ref: 7 }, { updated_at: "later" }]) {
    const known = lookup(true, bound)
    assert.deepEqual(await decideOwnership(signed({ data: { ...data, ...invalid } }), ours, known, known),
      { action: "reject", httpStatus: 400, reason: "invalid_payment" })
  }
  const replayed = lookup(false, bound)
  assert.deepEqual(await decideOwnership(signed({ data: { ...data, source_amount: crypto } }), ours, replayed, replayed),
    { action: "reject", httpStatus: 400, reason: "invalid_payment" })
  assert.deepEqual(replayed.calls, [`payment:${paymentId}`, `recover:order-1:${paymentId}`])
  const envelopeOnly = lookup(true, bound)
  assert.deepEqual(await decideOwnership(signed({ occurred_at: null, data }), ours, envelopeOnly, envelopeOnly),
    { action: "reject", httpStatus: 400, reason: "invalid_payment" })
})

test("client_ref uses the vd platform code with a random suffix", () => {
  const refs = new Set(Array.from({ length: 50 }, generateClientRef))
  assert.equal(refs.size, 50)
  for (const ref of refs) assert.match(ref, CLIENT_REF)
})
