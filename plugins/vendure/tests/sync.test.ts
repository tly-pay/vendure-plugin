import assert from "node:assert/strict"
import { test } from "node:test"
import { OrderStateTransitionError } from "@vendure/core"
import { Connection } from "../src/connection"
import { TlyStatus } from "../src/contracts"
import { PaymentAssociation, TlyPayCreationService } from "../src/creation-service"
import { tlyPayEligibilityChecker } from "../src/handler"
import { PaymentSync } from "../src/payment-sync"
import { TlyPayService } from "../src/service"
import { clientRef, fakeCore, memoryStore, release, storeA } from "./fixtures"

const connection = { apiKey: "tly_live_" + "a".repeat(32), storeId: storeA } as Connection

async function setup() {
  const { core, api } = fakeCore()
  const store = memoryStore()
  const creation = new TlyPayCreationService(api(), store, release, clientRef,
    async () => ({ storeId: storeA, sourceCurrency: "USD", sourceDecimals: 2, merchantDomain: "example.com" }))
  const created = await creation.createOrRecover({ channelToken: "channel_1", orderCode: "order-1",
    paymentMethodCode: "tly-pay", amountMinor: 1250, currencyCode: "USD", checkoutMode: "hosted", returnUrl: null })
  const claims = new Map<string, number>()
  const settled = new Map<string, { settled: boolean; err: string | null }>()
  const finished: [string, number, string][] = []
  const rejected: [string, string][] = []
  const settles: string[] = []
  const notes: TlyStatus[] = []
  const orders = { result: "settled", fail: false }
  let linked: Connection | null = connection
  const sync = new PaymentSync({
    findByPaymentId: (id) => store.findByPaymentId(id),
    recordAuthority: (id, view) => store.recordAuthority(id, view),
    async claimSettlement(id, now, until) {
      if (settled.get(id)?.settled) return "settled"
      if ((claims.get(id) ?? 0) > now.getTime()) return "busy"
      claims.set(id, until.getTime())
      return "claimed"
    },
    async finishSettlement(id, done, err) {
      claims.delete(id)
      settled.set(id, { settled: done, err })
    },
  }, {
    async finish(paymentId, version, outcome) { finished.push([paymentId, version, outcome]) },
    async reject(paymentId, outcome) { rejected.push([paymentId, outcome]) },
  }, {
    async settle(intent: PaymentAssociation) {
      settles.push(intent.paymentId!)
      if (orders.fail) throw new Error("database unavailable")
      return orders.result
    },
    async note(_intent, status) { notes.push(status) },
  }, async () => linked, async (apiKey: string) => api(apiKey), async () => clientRef, release.paymentRecoveryDelaySecs)
  const payment = [...core.payments.values()][0]!
  return { core, store, created, sync, payment, settles, notes, finished, rejected, settled, orders,
    unlink: () => { linked = null }, relink: (next: Connection) => { linked = next } }
}

test("a Payment created in USD settles after the Store switched its pricing currency to EUR", async () => {
  const { created, sync, payment, settles, finished, rejected, relink } = await setup()
  // The connection check saw the new currency: checkout is withdrawn, the credentials are kept.
  relink({ ...connection, sourceCurrency: "EUR", ready: false, lastErr: "currency_mismatch" })
  Object.assign(payment, { status: "paid", version: 2 })
  // The authoritative Payment is checked against its intent (Store, currency, amount), not the Store's currency.
  assert.equal(await sync.sync(created.paymentId!), "settled")
  assert.deepEqual(settles, [created.paymentId])
  assert.deepEqual(finished, [[created.paymentId, 2, "applied"]])
  assert.deepEqual(rejected, [])
})

test("Vendure's eligibility check lets the plugin settle a verified paid Payment after the Store changed", async () => {
  const { created, store } = await setup()
  // The connection check withdrew checkout after the Store switched its pricing currency.
  const service = { connections: { available: async () => null }, associations: store }
  await tlyPayEligibilityChecker.init({ get: () => ({
    eligible: (order: never) => TlyPayService.prototype.eligible.call(service as never, order),
    settlable: (ctx: never, order: never) => TlyPayService.prototype.settlable.call(service as never, ctx, order),
  }) } as never)
  const admin = { apiType: "admin", channel: { token: "channel_1" } } as never
  const shop = { apiType: "shop", channel: { token: "channel_1" } } as never
  const order = { code: "order-1", totalWithTax: 1250, currencyCode: "USD" } as never
  const eligible = (ctx: never, candidate: never = order) => tlyPayEligibilityChecker.check(ctx, candidate, [], {} as never)
  assert.equal(await eligible(admin), false)
  await store.recordAuthority(created.id, { ...created.view, status: "paid", statusVersion: 2 })
  assert.equal(await eligible(admin), true)
  // Customers are not offered the method, and another total is not this Payment.
  assert.equal(await eligible(shop), false)
  assert.equal(await eligible(admin, { code: "order-1", totalWithTax: 1300, currencyCode: "USD" } as never), false)
})

test("a paid Payment settles the Vendure Order once and marks its Events applied", async () => {
  const { created, sync, payment, settles, finished, settled } = await setup()
  Object.assign(payment, { status: "paid", version: 2 })
  assert.equal(await sync.sync(created.paymentId!), "settled")
  assert.deepEqual(settles, [created.paymentId])
  assert.deepEqual(finished, [[created.paymentId, 2, "applied"]])
  assert.deepEqual(settled.get(created.id), { settled: true, err: null })
  // A second delivery of the same paid version does not settle again and still completes its Events.
  assert.equal(await sync.sync(created.paymentId!), "already_settled")
  assert.deepEqual(settles, [created.paymentId])
  assert.deepEqual(finished[1], [created.paymentId, 2, "applied"])
})

test("statuses that need attention add one Order note and never settle", async () => {
  const { created, sync, payment, settles, notes } = await setup()
  Object.assign(payment, { status: "review_required", version: 2 })
  assert.equal(await sync.sync(created.paymentId!), "applied")
  assert.equal(await sync.sync(created.paymentId!), "applied")
  Object.assign(payment, { status: "expired", version: 3 })
  await sync.sync(created.paymentId!)
  assert.deepEqual(notes, ["review_required", "expired"])
  assert.deepEqual(settles, [])
})

test("an Order that cannot take the payment records the code; a failing settlement is retried", async () => {
  const context = await setup()
  Object.assign(context.payment, { status: "paid", version: 2 })
  context.orders.fail = true
  await assert.rejects(context.sync.sync(context.created.paymentId!), /database unavailable/)
  assert.deepEqual(context.finished, [])
  context.orders.fail = false
  context.orders.result = "amount_mismatch"
  assert.equal(await context.sync.sync(context.created.paymentId!), "amount_mismatch")
  assert.deepEqual(context.settled.get(context.created.id), { settled: false, err: "amount_mismatch" })
  assert.deepEqual(context.finished, [[context.created.paymentId, 2, "amount_mismatch"]])
})

test("mismatched authority rejects the stored Events and a missing connection leaves them pending", async () => {
  const context = await setup()
  context.unlink()
  assert.equal(await context.sync.sync(context.created.paymentId!), "connection_unavailable")
  assert.deepEqual(context.rejected, [])
  const other = await setup()
  other.payment.body = JSON.stringify({ ...JSON.parse(other.payment.body), source_amount: { kind: "fiat", currency: "USD", amount_raw: "999" } })
  assert.equal(await other.sync.sync(other.created.paymentId!), "payment_amount_mismatch")
  assert.deepEqual(other.rejected, [[other.created.paymentId, "payment_amount_mismatch"]])
  assert.equal(await other.sync.sync("c" + "9".repeat(20) + "o"), "payment_association_missing")
})

test("a settlement claimed by another worker leaves the Events for the next sweep", async () => {
  const context = await setup()
  Object.assign(context.payment, { status: "paid", version: 2 })
  const now = new Date()
  const until = new Date(now.getTime() + 60_000)
  const sync = context.sync as unknown as { store: { claimSettlement(id: string, now: Date, until: Date): Promise<string> } }
  assert.equal(await sync.store.claimSettlement(context.created.id, now, until), "claimed")
  const finishedBefore = context.finished.length
  assert.equal(await context.sync.sync(context.created.paymentId!, now), "settle_busy")
  assert.equal(context.finished.length, finishedBefore)
})

type StoredOrder = { id: number; code: string; state: string; totalWithTax: number; currencyCode: string;
  payments: { transactionId: string; state: string }[] }

/**
 * Runs the service's settlement on Vendure-shaped fakes. A transaction works on a copy of the stored
 * Order and keeps it only when the work returns, as the database rolls back a transaction whose work
 * throws. Moving to ArrangingPayment first writes the recalculated total, then refuses or moves the
 * Order, as Vendure 3.8 does.
 */
function settlement(intent: PaymentAssociation, stored: StoredOrder, transition: { total: number; refuse: boolean }) {
  let committed = structuredClone(stored)
  let working = committed
  const added: unknown[] = []
  const service = {
    requestContexts: { create: async (input: object) => ({ ...input }) },
    connection: {
      async withTransaction<T>(_ctx: unknown, work: (tx: unknown) => Promise<T>): Promise<T> {
        working = structuredClone(committed)
        const result = await work({})
        committed = working
        return result
      },
    },
    orders: {
      async findOneByCode(_ctx: unknown, code: string) {
        return working.code === code ? structuredClone(working) : undefined
      },
      async transitionToState(_ctx: unknown, _id: number, state: string) {
        working.totalWithTax = transition.total
        if (transition.refuse) {
          return new OrderStateTransitionError({ fromState: working.state, toState: state,
            transitionError: "the selected ShippingMethod is no longer eligible" })
        }
        working.state = state
        return structuredClone(working)
      },
      async addPaymentToOrder(_ctx: unknown, _id: number, input: { metadata: { paymentId: string } }) {
        added.push(input)
        working.payments.push({ transactionId: input.metadata.paymentId, state: "Settled" })
        return structuredClone(working)
      },
    },
  }
  const { settleOrder } = TlyPayService.prototype as unknown as
    { settleOrder(this: unknown, intent: PaymentAssociation): Promise<string> }
  return { settle: () => settleOrder.call(service, intent), order: () => committed, added }
}

test("an Order back in AddingItems settles only when Vendure moves it to ArrangingPayment at the paid amount", async () => {
  const { created } = await setup()
  const order: StoredOrder = { id: 7, code: "order-1", state: "AddingItems", totalWithTax: 1250, currencyCode: "USD",
    payments: [] }
  // A refused transition adds no Payment and keeps neither the recalculation nor a new state.
  const refused = settlement(created, order, { total: 1300, refuse: true })
  assert.equal(await refused.settle(), "order_transition_refused")
  assert.deepEqual(refused.added, [])
  assert.deepEqual(refused.order(), order)
  // A transition whose recalculated total differs from the paid amount is rolled back the same way.
  const repriced = settlement(created, order, { total: 1300, refuse: false })
  assert.equal(await repriced.settle(), "amount_mismatch")
  assert.deepEqual(repriced.added, [])
  assert.deepEqual(repriced.order(), order)
  // The same total after the recalculation settles the Order once.
  const moved = settlement(created, order, { total: 1250, refuse: false })
  assert.equal(await moved.settle(), "settled")
  assert.deepEqual(moved.added, [{ method: "tly-pay", metadata: { paymentId: created.paymentId } }])
  assert.equal(moved.order().state, "ArrangingPayment")
  assert.equal(await moved.settle(), "already_settled")
  assert.equal(moved.added.length, 1)
})
