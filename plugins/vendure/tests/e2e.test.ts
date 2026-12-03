import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { after, before, test } from "node:test"
import { InitialData, LanguageCode, mergeConfig } from "@vendure/core"
import { createTestEnvironment, registerInitializer, SqljsInitializer, testConfig } from "@vendure/testing"
import gql from "graphql-tag"
import { fakeCore, release, secret } from "./fixtures"

// End to end: the compiled plugin inside a real Vendure server (sql.js), with TLY Pay answered by the
// same fake as the unit tests. Covers connecting, offering the method, creating a Payment for the active
// Order, settling it from a signed Webhook and cancelling an unpaid Payment with its Order.

const dist = join(__dirname, "..", "dist")
const releaseFile = join(dist, "release-config.json")
const work = mkdtempSync(join(tmpdir(), "tly-pay-vendure-e2e-"))
const publicUrl = "https://shop.example.com"
const adminUrl = `${publicUrl}/dashboard/tly-pay`

const { core, transport } = fakeCore()
const realFetch = globalThis.fetch
// TLY Pay answers on the release's example.com Origins; everything else (the test server) is real.
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  if (!url.hostname.endsWith("example.com")) return realFetch(input, init)
  const cancel = /^\/v1\/payments\/([^/]+)\/cancel$/.exec(url.pathname)
  if (cancel) {
    const payment = [...core.payments.values()].find((value) => value.paymentId === cancel[1])
    if (payment && payment.status === "open") Object.assign(payment, { status: "cancelled", version: payment.version + 1 })
  }
  return transport(url, init)
}) as typeof fetch

const initialData: InitialData = {
  defaultLanguage: LanguageCode.en,
  defaultZone: "Europe",
  countries: [{ name: "United Kingdom", code: "GB", zone: "Europe" }],
  taxRates: [{ name: "Standard Tax", percentage: 0 }],
  shippingMethods: [{ name: "Standard Shipping", price: 500 }],
  paymentMethods: [],
  collections: [],
}

let env: ReturnType<typeof createTestEnvironment>
let port = 0

before(async () => {
  // The compiled plugin reads its release constants beside itself, as the packaged one does.
  writeFileSync(releaseFile, JSON.stringify(release))
  const products = join(work, "products.csv")
  writeFileSync(products, [
    "name,slug,description,assets,facets,optionGroups,optionValues,sku,price,taxCategory,stockOnHand,trackInventory,"
      + "variantAssets,variantFacets",
    "Mug,mug,A mug,,,,,MUG-1,12.50,standard,100,false,,",
  ].join("\n"))
  port = await freePort()
  registerInitializer("sqljs", new SqljsInitializer(work))
  // The built package, not the sources: `npm test` compiles dist/ first.
  const { TlyPayPlugin } = await import(pathToFileURL(join(dist, "index.js")).href) as typeof import("../src/index")
  env = createTestEnvironment(mergeConfig(testConfig, {
    apiOptions: { port },
    plugins: [TlyPayPlugin.init({ publicUrl, secretKey: "k".repeat(32) })],
  }))
  await env.server.init({ initialData, productsCsvPath: products, customerCount: 1 })
  await env.adminClient.asSuperAdmin()
})

after(async () => {
  await env?.server.destroy()
  globalThis.fetch = realFetch
  rmSync(releaseFile, { force: true })
  rmSync(work, { recursive: true, force: true })
})

test("connects through the consent page and the registry callback", async () => {
  const start = await env.adminClient.query(gql`mutation { tlyPayStartConnect(adminUrl: "${adminUrl}", popup: false) {
    url result } }`)
  const consent = new URL(start.tlyPayStartConnect.url)
  assert.equal(`${consent.origin}${consent.pathname}`, "https://app.example.com/connect/vendure")
  assert.equal(consent.searchParams.get("redirect_uri"), `${publicUrl}/tly-pay/connect/return`)
  assert.equal(consent.searchParams.get("currency"), "USD")

  // TLY Pay sends the browser back to the public callback, which forwards state and code to the Dashboard.
  const state = consent.searchParams.get("state")!
  const back = await realFetch(`http://localhost:${port}/tly-pay/connect/return?state=${state}&code=pca1.code`,
    { redirect: "manual" })
  const target = new URL(back.headers.get("location")!)
  assert.equal(`${target.origin}${target.pathname}`, adminUrl)
  assert.equal(target.searchParams.get("tly_code"), "pca1.code")

  const done = await env.adminClient.query(gql`mutation Complete($state: String!, $code: String!) {
    tlyPayCompleteConnect(state: $state, code: $code) { result retry } }`, { state, code: "pca1.code" })
  assert.deepEqual(done.tlyPayCompleteConnect, { result: "saved", retry: false })
  assert.equal(core.exchanges.length, 1)

  // Returning again finds nothing pending: the page relays connection_expired and closes the window.
  const used = await realFetch(`http://localhost:${port}/tly-pay/connect/return?state=${state}&code=pca1.code`,
    { redirect: "manual" })
  assert.equal(used.status, 200)
  assert.match(used.headers.get("content-type") ?? "", /^text\/html/)
  assert.match(used.headers.get("content-security-policy") ?? "", /script-src 'sha256-[A-Za-z0-9+/]+=*'/)
  assert.match(await used.text(), /"result":"connection_expired".*window\.close\(\)/)

  const status = await env.adminClient.query(gql`query { tlyPayStatus { connected state paymentsReady currency
    webhookUrl } }`)
  assert.deepEqual(status.tlyPayStatus, { connected: true, state: "ok", paymentsReady: true, currency: "USD",
    webhookUrl: `${publicUrl}/tly-pay/webhook` })

  const method = await env.adminClient.query(gql`mutation { tlyPayCreatePaymentMethod(name: "Crypto payment") {
    result } }`)
  assert.equal(method.tlyPayCreatePaymentMethod.result, "payment_method_created")
})

test("creates a Payment for the active Order and settles it from a signed Webhook", async () => {
  const code = await orderReadyForPayment("buyer-one@example.com")
  const checkout = await env.shopClient.query(gql`query { tlyPayCheckout { available checkoutMode title } }`)
  assert.deepEqual(checkout.tlyPayCheckout, { available: true, checkoutMode: "hosted", title: "Crypto payment" })

  const session = await createPayment()
  const created = JSON.parse(core.posts.at(-1)!.body)
  assert.equal(created.order_ref, code)
  assert.deepEqual(created.source_amount, { kind: "fiat", currency: "USD", amount_raw: "1750" })
  assert.equal(session.checkoutMode, "hosted")
  // Hosted: the paid Hosted page links back to the storefront's return page; no checkout_origin.
  assert.equal(created.return_url, "https://shop.example.com/checkout/confirmation")
  assert.equal("checkout_origin" in created, false)
  assert.equal(session.returnUrl, "https://shop.example.com/checkout/confirmation")

  // TLY Pay reports the Payment paid; the plugin verifies the signature, reads the Payment back and settles.
  const payment = [...core.payments.values()].find((value) => value.paymentId === session.paymentId)!
  Object.assign(payment, { status: "paid", version: 2 })
  const answer = await webhook(created, session.paymentId, "paid", 2)
  assert.equal(answer.status, 204)
  const order = await waitFor(async () => {
    const result = await env.adminClient.query(gql`query Order($code: String!) { orders(options: {
      filter: { code: { eq: $code } } }) { items { state payments { state transactionId method } } } }`, { code })
    const found = result.orders.items[0]
    return found?.state === "PaymentSettled" ? found : null
  })
  assert.deepEqual(order.payments, [{ state: "Settled", transactionId: session.paymentId, method: "tly-pay" }])

  // A replay of the same Event changes nothing.
  assert.equal((await webhook(created, session.paymentId, "paid", 2)).status, 204)
})

test("cancelling an Order cancels its unpaid TLY Pay Payment", async () => {
  await orderReadyForPayment("buyer-two@example.com")
  const session = await createPayment()
  const order = await env.shopClient.query(gql`query { activeOrder { id } }`)
  const cancelled = await env.adminClient.query(gql`mutation Cancel($id: ID!) {
    transitionOrderToState(id: $id, state: "Cancelled") { ... on Order { state } ... on OrderStateTransitionError {
      transitionError } } }`, { id: order.activeOrder.id })
  assert.equal(cancelled.transitionOrderToState.state, "Cancelled")
  await waitFor(async () => core.calls.includes(`POST /v1/payments/${session.paymentId}/cancel`) || null)
})

test("rejects a Webhook with a wrong signature", async () => {
  const response = await realFetch(`http://localhost:${port}/tly-pay/webhook`, { method: "POST",
    headers: { "content-type": "application/json", "x-tly-webhook-id": "e00000000000000000000v",
      "x-tly-webhook-timestamp": String(Math.floor(Date.now() / 1000)), "x-tly-webhook-signature": "v1=" + "0".repeat(64) },
    body: "{}" })
  assert.equal(response.status, 401)
})

async function orderReadyForPayment(email: string): Promise<string> {
  await env.shopClient.asAnonymousUser()
  const added = await env.shopClient.query(gql`mutation { addItemToOrder(productVariantId: "T_1", quantity: 1) {
    ... on Order { code } } }`)
  await env.shopClient.query(gql`mutation Customer($email: String!) { setCustomerForOrder(input: {
    emailAddress: $email, firstName: "Ada", lastName: "Buyer" }) { ... on Order { id } } }`, { email })
  await env.shopClient.query(gql`mutation { setOrderShippingAddress(input: { streetLine1: "1 Main Street",
    city: "London", postalCode: "N1 1AA", countryCode: "GB" }) { ... on Order { id } } }`)
  const methods = await env.shopClient.query(gql`query { eligibleShippingMethods { id } }`)
  await env.shopClient.query(gql`mutation Ship($id: [ID!]!) { setOrderShippingMethod(shippingMethodId: $id) {
    ... on Order { id } } }`, { id: [methods.eligibleShippingMethods[0].id] })
  const moved = await env.shopClient.query(gql`mutation { transitionOrderToState(state: "ArrangingPayment") {
    ... on Order { state } } }`)
  assert.equal(moved.transitionOrderToState.state, "ArrangingPayment")
  return added.addItemToOrder.code
}

async function createPayment() {
  const result = await env.shopClient.query(gql`mutation { createTlyPayPayment(
    returnUrl: "https://shop.example.com/checkout/confirmation") { paymentId checkoutMode hostedUrl returnUrl } }`)
  return result.createTlyPayPayment as { paymentId: string; checkoutMode: string; hostedUrl: string; returnUrl: string | null }
}

async function webhook(request: Record<string, unknown>, paymentId: string, status: string, version: number) {
  const body = JSON.stringify({ schema_version: "1", event_id: `e${String(version).padStart(20, "0")}v`,
    event_type: "payment.updated", occurred_at: new Date().toISOString(), data: {
      payment_id: paymentId, order_ref: request.order_ref, client_ref: request.client_ref, status, status_version: version,
      source_amount: { ...(request.source_amount as object), decimals: 2 },
      created_at: "2026-10-19T00:00:00Z", payment_expires_at: "2026-10-19T01:00:00Z", updated_at: new Date().toISOString() } })
  const timestamp = Math.floor(Date.now() / 1000)
  return realFetch(`http://localhost:${port}/tly-pay/webhook`, { method: "POST", body, headers: {
    "content-type": "application/json", "x-tly-webhook-id": `e${String(version).padStart(20, "0")}v`,
    "x-tly-webhook-timestamp": String(timestamp),
    "x-tly-webhook-signature": "v1=" + createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex") } })
}

async function waitFor<T>(probe: () => Promise<T | null>, timeoutMs = 15_000): Promise<T> {
  const end = Date.now() + timeoutMs
  for (;;) {
    const value = await probe()
    if (value !== null && value !== false) return value
    if (Date.now() > end) throw new Error("timed out waiting for the plugin")
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      server.close(() => resolve(typeof address === "object" && address ? address.port : 0))
    })
  })
}
