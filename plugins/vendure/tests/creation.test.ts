import assert from "node:assert/strict"
import { test } from "node:test"
import { Connection, ConnectionService } from "../src/connection"
import { CreatePaymentInput, StoreBinding, TlyPayCreationService } from "../src/creation-service"
import { decideOwnership } from "../src/ownership"
import { TlyPayService } from "../src/service"
import { clientRef, fakeCore, memoryStore, paymentId, release, signedEvent, storeA, storeB } from "./fixtures"

const checkout: CreatePaymentInput = { channelToken: "channel_1", orderCode: "order-1", paymentMethodCode: "tly-pay",
  amountMinor: 1250, currencyCode: "USD", checkoutMode: "hosted", returnUrl: null }
const event = () => signedEvent()

function setup(batchSize?: number) {
  const { core, api } = fakeCore()
  const store = memoryStore(batchSize)
  const binding: StoreBinding = { storeId: storeA, sourceCurrency: "USD", sourceDecimals: 2, merchantDomain: "example.com" }
  const service = new TlyPayCreationService(api(), store, release, clientRef, async () => ({ ...binding, storeId: core.storeId }))
  return { core, store, service, binding }
}

test("the creation service requires this installation's client_ref", () => {
  const { api } = fakeCore()
  assert.throws(() => new TlyPayCreationService(api(), memoryStore(), release, "wc_0123456789abcdefghij",
    async () => { throw new Error("unused") }), /client_ref/)
})

test("a lost create response stays creating and a Webhook replay binds and processes it", async () => {
  const { core, store, service } = setup()
  core.plan = ["lose"]
  await assert.rejects(service.createOrRecover(checkout), /pending/)
  const [intent] = store.rows
  assert.equal(intent!.state, "creating")
  assert.deepEqual(JSON.parse(intent!.requestBody), { order_ref: "order-1", client_ref: clientRef,
    source_amount: { kind: "fiat", currency: "USD", amount_raw: "1250" } })
  assert.match(intent!.idempotencyKey, /^vendure_[A-Za-z0-9_-]{43}$/)
  const decision = await decideOwnership(event(), clientRef, store, service)
  assert.equal(decision.action, "process")
  assert.equal(intent!.state, "bound")
  assert.equal(intent!.paymentId, paymentId)
  assert.deepEqual(core.posts.map((post) => post.key), [intent!.idempotencyKey, intent!.idempotencyKey])
  assert.equal(core.posts[1]!.body, intent!.requestBody)
  assert.equal(core.payments.size, 1)
})

test("scheduled recovery replays a creating intent only after the recovery delay", async () => {
  const { core, store, service } = setup()
  core.plan = [503]
  await assert.rejects(service.createOrRecover(checkout), /pending/)
  const created = store.rows[0]!.createdAt.getTime()
  assert.deepEqual(await service.recoverDue(new Date(created + 120_000)), { bound: 0, failed: 0, pending: 0 })
  assert.equal(core.posts.length, 1)
  assert.deepEqual(await service.recoverDue(new Date(created + 120_001)), { bound: 1, failed: 0, pending: 0 })
  assert.equal(store.rows[0]!.state, "bound")
  assert.equal(store.rows[0]!.hostedUrl, "https://pay.example.com/#payment_id=" + paymentId)
  const retried = await service.createOrRecover(checkout)
  assert.equal(retried.paymentId, paymentId)
  assert.equal(core.posts.length, 2)
})

test("a transient replay failure during a Webhook answers 503 and a later delivery binds", async () => {
  const { core, store, service } = setup()
  core.plan = ["lose", 503]
  await assert.rejects(service.createOrRecover(checkout), /pending/)
  assert.deepEqual(await decideOwnership(event(), clientRef, store, service), { action: "retry", httpStatus: 503 })
  assert.equal(store.rows[0]!.state, "creating")
  assert.equal((await decideOwnership(event(), clientRef, store, service)).action, "process")
  assert.equal(store.rows[0]!.paymentId, paymentId)
  assert.equal(new Set(core.posts.map((post) => post.key)).size, 1)
})

test("an intent of another Store is marked failed and never replayed", async () => {
  const { core, store, service } = setup()
  core.plan = [503]
  await assert.rejects(service.createOrRecover(checkout), /pending/)
  core.storeId = storeB
  assert.deepEqual(await decideOwnership(event(), clientRef, store, service),
    { action: "ignore", httpStatus: 204, reason: "no_intent" })
  assert.deepEqual([store.rows[0]!.state, store.rows[0]!.err], ["failed", "store_changed"])
  assert.equal(core.posts.length, 1)
  assert.deepEqual(await service.recoverDue(new Date(Date.UTC(2027, 0, 1))), { bound: 0, failed: 0, pending: 0 })
  assert.equal(core.posts.length, 1)
})

test("a definitive rejection fails the intent while 401 keeps it recoverable", async () => {
  const { core, store, service } = setup()
  core.plan = [400]
  await assert.rejects(service.createOrRecover(checkout), /payment_rejected/)
  assert.deepEqual([store.rows[0]!.state, store.rows[0]!.err], ["failed", "rejected_400"])
  assert.deepEqual(await service.recoverDue(new Date(Date.UTC(2027, 0, 1))), { bound: 0, failed: 0, pending: 0 })
  assert.equal(core.posts.length, 1)

  core.plan = [401]
  await assert.rejects(service.createOrRecover(checkout), /pending/)
  assert.equal(store.rows.length, 2)
  assert.equal(store.rows[1]!.state, "creating")
  assert.notEqual(store.rows[1]!.idempotencyKey, store.rows[0]!.idempotencyKey)
})

test("scheduled recovery rotates intents that keep failing behind the ones not yet attempted", async () => {
  const { core, store, service } = setup(2)
  core.plan = [503, 503, 503]
  for (const orderCode of ["order-a", "order-b", "order-c"]) {
    await assert.rejects(service.createOrRecover({ ...checkout, orderCode }), /pending/)
  }
  const [a, b, c] = store.rows
  const due = new Date(Date.UTC(2027, 0, 1))
  core.plan = [401, 401]
  assert.deepEqual(await service.recoverDue(due), { bound: 0, failed: 0, pending: 2 })
  assert.deepEqual(core.posts.slice(3).map((post) => post.key), [a!.idempotencyKey, b!.idempotencyKey])
  assert.deepEqual([a!.lastAttemptAt, b!.lastAttemptAt, c!.lastAttemptAt], [due, due, null])
  core.plan = ["ok", 401]
  const later = new Date(due.getTime() + 60_000)
  assert.deepEqual(await service.recoverDue(later), { bound: 1, failed: 0, pending: 1 })
  assert.deepEqual(core.posts.slice(5).map((post) => post.key), [c!.idempotencyKey, a!.idempotencyKey])
  assert.deepEqual([a!.state, c!.state], ["creating", "bound"])
  assert.equal(a!.lastAttemptAt, later)
})

test("checkout retry reuses the unbound intent and a changed amount starts a new one", async () => {
  const { core, store, service } = setup()
  core.plan = [503, 503]
  await assert.rejects(service.createOrRecover(checkout), /pending/)
  await assert.rejects(service.createOrRecover(checkout), /pending/)
  assert.equal(store.rows.length, 1)
  assert.equal(core.posts[0]!.key, core.posts[1]!.key)
  const changed = await service.createOrRecover({ ...checkout, amountMinor: 1300 })
  assert.equal(store.rows.length, 2)
  assert.notEqual(store.rows[1]!.idempotencyKey, store.rows[0]!.idempotencyKey)
  assert.equal(changed.paymentId, paymentId)
  assert.equal(store.rows[0]!.state, "creating")
})

test("embedded mode freezes checkout_origin and return_url in the intent, which keeps its mode", async () => {
  const { core, store, service } = setup()
  const embedded = { ...checkout, checkoutMode: "embedded" as const, returnUrl: "https://shop.example.com/order/order-1?x=1" }
  const created = await service.createOrRecover(embedded)
  assert.deepEqual(JSON.parse(created.requestBody), { order_ref: "order-1", client_ref: clientRef,
    source_amount: { kind: "fiat", currency: "USD", amount_raw: "1250" },
    checkout_origin: "https://shop.example.com", return_url: "https://shop.example.com/order/order-1?x=1" })
  // A later hosted setting replays the same intent unchanged.
  const again = await service.createOrRecover(checkout)
  assert.equal(again.id, created.id)
  assert.equal(store.rows.length, 1)
  assert.equal(core.posts.length, 1)
})

test("embedded mode requires an HTTPS return page on any domain, not only the Store's website", async () => {
  const { store, service } = setup()
  for (const returnUrl of [null, "http://shop.example.com/done", "https://example.com:8443/x",
    "https://user:pw@shop.example.com/x", "https://shop.example.com/x#frag"]) {
    await assert.rejects(service.createOrRecover({ ...checkout, checkoutMode: "embedded", returnUrl }), /return_url_invalid/)
  }
  assert.equal(store.rows.length, 0)
  // The Store website is optional: a storefront on another domain gets the embedded window as well.
  const ok = await service.createOrRecover({ ...checkout, checkoutMode: "embedded", returnUrl: "https://shop.other.test/done" })
  assert.equal(JSON.parse(ok.requestBody).checkout_origin, "https://shop.other.test")
})

test("hosted mode sends a usable return page as return_url without checkout_origin", async () => {
  const { core, service } = setup()
  const created = await service.createOrRecover({ ...checkout, returnUrl: "https://shop.other.test/order/order-1?x=1" })
  assert.deepEqual(JSON.parse(created.requestBody), { order_ref: "order-1", client_ref: clientRef,
    source_amount: { kind: "fiat", currency: "USD", amount_raw: "1250" },
    return_url: "https://shop.other.test/order/order-1?x=1" })
  assert.equal(core.posts[0]!.body, created.requestBody)
})

test("hosted mode leaves out a return page embedded mode would refuse, and still creates the Payment", async () => {
  for (const returnUrl of ["http://shop.example.com/done", "https://example.com:8443/x",
    "https://user:pw@shop.example.com/x", "https://shop.example.com/x#frag", "/order/order-1"]) {
    const { core, service } = setup()
    const created = await service.createOrRecover({ ...checkout, returnUrl })
    assert.deepEqual(JSON.parse(created.requestBody), { order_ref: "order-1", client_ref: clientRef,
      source_amount: { kind: "fiat", currency: "USD", amount_raw: "1250" } }, returnUrl)
    assert.equal(core.posts.length, 1)
  }
})

test("a hosted intent stored without return_url replays exactly as stored", async () => {
  const { core, store, service } = setup()
  // The body hosted intents of 1.0.1 and earlier stored, before hosted mode sent a return page.
  const legacy = `{"order_ref":"order-1","client_ref":"${clientRef}","source_amount":{"kind":"fiat","currency":"USD","amount_raw":"1250"}}`
  core.plan = ["lose"]
  await assert.rejects(service.createOrRecover(checkout), /pending/)
  assert.equal(store.rows[0]!.requestBody, legacy)
  // The storefront now passes a return page; the retry and the scheduled recovery keep the stored body.
  core.plan = [503]
  await assert.rejects(service.createOrRecover({ ...checkout, returnUrl: "https://shop.example.com/order/order-1" }), /pending/)
  assert.deepEqual(await service.recoverDue(new Date(Date.UTC(2027, 0, 1))), { bound: 1, failed: 0, pending: 0 })
  assert.equal(store.rows.length, 1)
  assert.deepEqual(core.posts.map((post) => post.body), [legacy, legacy, legacy])
  assert.equal(new Set(core.posts.map((post) => post.key)).size, 1)
})

test("an expired Payment is not reused; the next attempt creates a new one with a new key", async () => {
  const { core, store, service } = setup()
  const first = await service.createOrRecover(checkout)
  const payment = [...core.payments.values()][0]!
  Object.assign(payment, { status: "expired", version: 2 })
  await store.recordAuthority(first.id, { ...first.view, status: "expired", statusVersion: 2 })
  const second = await service.createOrRecover(checkout)
  assert.notEqual(second.id, first.id)
  assert.notEqual(second.paymentId, first.paymentId)
  assert.equal(store.rows[1]!.attemptNo, 2)
  assert.notEqual(core.posts[1]!.key, core.posts[0]!.key)
})

test("an Order in another currency than the Store is rejected before any intent", async () => {
  const { store, service } = setup()
  await assert.rejects(service.createOrRecover({ ...checkout, currencyCode: "EUR" }), /currency_mismatch/)
  assert.equal(store.rows.length, 0)
})

test("continuing an Order reuses its Payment after the Store changed its pricing currency; a new one is refused", async () => {
  const { core, api } = fakeCore()
  const store = memoryStore()
  const usd = { storeId: storeA, storeStatus: "active", sourceKind: "fiat", sourceCurrency: "USD", sourceDecimals: 2,
    merchantDomain: "example.com", paymentsReady: true, ready: true, lastErr: "" } as Connection
  let linked = usd
  const order = { code: "order-1", state: "ArrangingPayment", totalWithTax: 1250, currencyCode: "USD" }
  // The service's checkout on its real creation and availability rules; the Store reads the saved connection.
  const service = {
    release: async () => release,
    activeOrders: { getActiveOrder: async () => order },
    channelMethods: async () => [{ code: "tly-pay", enabled: true }],
    connections: { get: async () => linked,
      available: (currency: string) => ConnectionService.prototype.available.call({ get: async () => linked } as never, currency) },
    creation: async () => new TlyPayCreationService(api(), store, release, clientRef, async () => linked),
    checkoutSettings: { get: async () => "hosted" },
  }
  const pay = () => TlyPayService.prototype.createPayment.call(service as never,
    { session: {}, channel: { token: "channel_1" } } as never, null)
  assert.equal((await pay()).paymentId, paymentId)
  // The connection check keeps the saved facts and withdraws checkout; a reconnect saves the new currency.
  for (const changed of [{ ...usd, ready: false, lastErr: "currency_mismatch" }, { ...usd, sourceCurrency: "EUR" }]) {
    linked = changed
    assert.equal((await pay()).paymentId, paymentId)
    order.totalWithTax = 1300
    await assert.rejects(pay(), /checkout_unavailable/)
    order.totalWithTax = 1250
    order.code = "order-2"
    await assert.rejects(pay(), /checkout_unavailable/)
    order.code = "order-1"
    linked = { ...changed, storeId: storeB }
    await assert.rejects(pay(), /checkout_unavailable/)
  }
  assert.equal(store.rows.length, 1)
  assert.equal(core.posts.length, 1)
})
