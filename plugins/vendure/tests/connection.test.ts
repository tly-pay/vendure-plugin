import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { test } from "node:test"
import type { Response } from "express"
import { TlyPayController } from "../src/api"
import { ConnectFlow } from "../src/connect-flow"
import { Connection, ConnectionService, connectionUrls } from "../src/connection"
import { ReleaseConfig, SiteMode, siteRelease } from "../src/release-config"
import { SecretBox } from "../src/secret-box"
import type { TlyPayService } from "../src/service"
import { endpointId, fakeCore, memoryRecords, pendingSecret, release, sealed, secret, secretKey, storeB } from "./fixtures"

const publicUrl = "https://shop.example.com/vendure/"
const adminUrl = "https://shop.example.com/dashboard/tly-pay"

function setup(options: { release?: ReleaseConfig | null; now?: () => number; key?: string } = {}) {
  const { core, api } = fakeCore()
  const table = memoryRecords()
  const records = sealed(table, options.key)
  const now = options.now ?? (() => 1_800_000_000)
  const packaged = options.release === undefined ? release : options.release
  const site = { mode: "standard" as SiteMode }
  const connections = new ConnectionService({ records, release: async () => packaged === null ? null : siteRelease(packaged, site.mode),
    publicUrl, api, nowSecs: now })
  const flow = new ConnectFlow(records, connections, now)
  return { core, table, records, connections, flow, site }
}

async function startAndReturn(flow: ConnectFlow, userId = "1") {
  const url = new URL(await flow.start({ userId, adminUrl, popup: true, currency: "USD" }))
  const state = url.searchParams.get("state")!
  const target = new URL((await flow.returnTarget(state, "pca1.org.state.token"))!)
  return { url, state, target }
}

test("the registry routes are mounted under the public URL and require public HTTPS", () => {
  assert.deepEqual(connectionUrls(publicUrl), { callback: "https://shop.example.com/vendure/tly-pay/connect/return",
    webhook: "https://shop.example.com/vendure/tly-pay/webhook" })
  for (const url of ["http://shop.example.com", "https://127.0.0.1", "https://localhost", "https://shop.example.com:8443",
    "https://shop.example.com/?x=1", "https://user:pw@shop.example.com"]) {
    assert.throws(() => connectionUrls(url), /https_required/)
  }
})

test("start keeps PKCE server-side and opens the consent page with the exact registry URLs", async () => {
  const { flow, table } = setup()
  const { url, state, target } = await startAndReturn(flow)
  assert.equal(`${url.origin}${url.pathname}`, "https://app.example.com/connect/vendure")
  assert.deepEqual([...url.searchParams.keys()], ["state", "code_challenge", "redirect_uri", "webhook_url", "currency",
    "bound_store_id"])
  assert.equal(url.searchParams.get("redirect_uri"), "https://shop.example.com/vendure/tly-pay/connect/return")
  assert.equal(url.searchParams.get("webhook_url"), "https://shop.example.com/vendure/tly-pay/webhook")
  assert.equal(url.searchParams.get("currency"), "USD")
  assert.equal(url.searchParams.get("bound_store_id"), "")
  assert.match(url.searchParams.get("code_challenge")!, /^[A-Za-z0-9_-]{43}$/)
  // The verifier is sealed at rest and never part of the browser URL.
  assert.doesNotMatch(table.rows.get("pending_connect")!.value, /verifier|USD/)
  assert.equal(`${target.origin}${target.pathname}`, adminUrl)
  assert.deepEqual(Object.fromEntries(target.searchParams), { tly_popup: "1", tly_state: state, tly_code: "pca1.org.state.token" })
  const stale = new URL((await flow.returnTarget("x".repeat(43), "code"))!)
  assert.equal(stale.searchParams.get("tly_result"), "connection_expired")
})

test("completion exchanges once, saves the connection and acknowledges the Secrets after saving", async () => {
  const { core, flow, connections } = setup()
  const { url, state } = await startAndReturn(flow)
  assert.deepEqual(await flow.complete(state, "pca1.org.state.token", "2"), { result: "connection_expired", retry: false })
  assert.deepEqual(await flow.complete(state, "pca1.org.state.token", "1"), { result: "saved", retry: false })
  const verifier = core.exchanges[0]!.code_verifier as string
  assert.equal(createHash("sha256").update(verifier).digest("base64url"), url.searchParams.get("code_challenge"))
  assert.deepEqual(core.exchanges.map((body) => [body.code, body.redirect_uri, body.existing_api_key]),
    [["pca1.org.state.token", "https://shop.example.com/vendure/tly-pay/connect/return", ""]])
  assert.deepEqual(core.acks.map((ack) => ack.acknowledge), [false, true])
  const status = await connections.status()
  assert.equal(status.state, "ok")
  assert.equal(status.webhookUrl, "https://shop.example.com/vendure/tly-pay/webhook")
  assert.deepEqual(status.paymentAssets, [{ symbol: "USDT", name: "Tether", networks: ["tron"] }])
  assert.ok(await connections.available("USD"))
  assert.equal(await connections.available("EUR"), null)
  // The state is single use.
  assert.deepEqual(await flow.complete(state, "pca1.org.state.token", "1"), { result: "connection_expired", retry: false })
  // Reconnecting sends the installed key for lost-response recovery and the bound Store.
  const again = new URL(await flow.start({ userId: "1", adminUrl, popup: false, currency: "USD" }))
  assert.equal(again.searchParams.get("bound_store_id"), "s0000000000000000t")
  await flow.complete(again.searchParams.get("state")!, "pca1.second", "1")
  assert.equal(core.exchanges[1]!.existing_api_key, "tly_live_" + "a".repeat(32))
})

test("a cancelled consent keeps the existing configuration and an expired state is refused", async () => {
  let now = 1_800_000_000
  const { flow, connections } = setup({ now: () => now })
  const { state } = await startAndReturn(flow)
  assert.deepEqual(await flow.complete(state, "", "1"), { result: "connection_cancelled", retry: false })
  assert.equal((await connections.status()).state, "off")
  const second = await startAndReturn(flow)
  now += release.connectionTtlSecs
  assert.deepEqual(await flow.complete(second.state, "pca1.code", "1"), { result: "connection_expired", retry: false })
})

test("a transient exchange failure keeps the authorization for Retry; a platform rejection ends it", async () => {
  const { core, flow, connections } = setup()
  const { state } = await startAndReturn(flow)
  core.routes.set("/v1/store", [503])
  // The exchange succeeded but validation failed transiently: Retry reuses the saved credentials.
  assert.deepEqual(await flow.complete(state, "pca1.code", "1"), { result: "upstream_failed", retry: true })
  assert.deepEqual(await flow.complete(state, null, "1"), { result: "saved", retry: false })
  assert.equal(core.exchanges.length, 1)
  assert.equal((await connections.status()).state, "ok")

  const next = await startAndReturn(flow)
  core.routes.set("/v1/plugins/vendure/exchange", [{ status: 422, body: { err: "platform_currency_mismatch" } }])
  assert.deepEqual(await flow.complete(next.state, "pca1.code", "1"), { result: "platform_currency_mismatch", retry: false })
  assert.deepEqual(await flow.complete(next.state, null, "1"), { result: "connection_expired", retry: false })
})

test("an incomplete release and a non-HTTPS public URL are refused before any authorization", async () => {
  const { flow } = setup({ release: null })
  await assert.rejects(flow.start({ userId: "1", adminUrl, popup: true, currency: "USD" }), /connection_unavailable/)
  const { core, api } = fakeCore()
  const records = sealed()
  const insecure = new ConnectionService({ records, release: async () => release, publicUrl: "http://127.0.0.1:3000", api })
  await assert.rejects(new ConnectFlow(records, insecure).start({ userId: "1", adminUrl, popup: true, currency: "USD" }),
    /https_required/)
  assert.equal(core.calls.length, 0)
})

async function connected(options: Parameters<typeof setup>[0] = {}) {
  const context = setup(options)
  const { state } = await startAndReturn(context.flow)
  assert.equal((await context.flow.complete(state, "pca1.code", "1")).result, "saved")
  return context
}

test("a transient check failure keeps checkout and schedules an early check after Retry-After", async () => {
  let now = 1_800_000_000
  const { core, connections, records } = await connected({ now: () => now })
  core.routes.set("/v1/store", [{ status: 429, headers: { "retry-after": "90" }, body: { err: "rate_limited" } }])
  await connections.refresh()
  let stored = (await records.read<Connection>("connection"))!.data
  assert.deepEqual([stored.ready, stored.lastErr, stored.earlyCheckAt], [true, "rate_limited", now + 90])
  assert.ok(await connections.available("USD"))
  assert.equal((await connections.status()).unverified, true)
  assert.equal(await connections.earlyCheckDue(), false)
  now += 90
  assert.equal(await connections.earlyCheckDue(), true)
  // Without Retry-After the packaged recovery delay is used.
  core.routes.set("/v1/store", [502])
  await connections.refresh()
  stored = (await records.read<Connection>("connection"))!.data
  assert.equal(stored.earlyCheckAt, now + release.paymentRecoveryDelaySecs)
  await connections.refresh()
  stored = (await records.read<Connection>("connection"))!.data
  assert.deepEqual([stored.ready, stored.lastErr, stored.earlyCheckAt], [true, "", null])
})

test("a definitive rejection withdraws checkout until a later check succeeds", async () => {
  const { core, connections } = await connected()
  core.routes.set("/v1/store", [{ status: 401, body: { err: "unauthorized" } }])
  await connections.refresh()
  assert.equal((await connections.status()).state, "warn")
  assert.equal((await connections.status()).lastErr, "unauthorized")
  assert.equal(await connections.available("USD"), null)
  core.store = { ...core.store, status: "inactive" }
  await connections.refresh()
  assert.equal((await connections.status()).lastErr, "store_inactive")
  core.store = { ...core.store, status: "active" }
  await connections.refresh()
  assert.equal((await connections.status()).state, "ok")
  core.storeId = storeB
  await connections.refresh()
  assert.equal((await connections.status()).lastErr, "store_identity_mismatch")
})

test("a Store without a verified wallet stays connected but is not eligible until it is ready", async () => {
  const { core, connections } = await connected()
  core.store = { ...core.store, payments_ready: false, payment_assets: [] }
  await connections.refresh()
  const status = await connections.status()
  assert.deepEqual([status.connected, status.state, status.lastErr], [true, "pending", ""])
  assert.equal(await connections.available("USD"), null)
  core.store = { ...core.store, payments_ready: true }
  await connections.refresh()
  assert.equal((await connections.status()).state, "ok")
})

test("a confirmed rotation promotes the saved pending Secret and synchronizes the new one", async () => {
  const { core, connections, records } = await connected()
  core.secrets.pending = pendingSecret
  await connections.refresh()
  let stored = (await records.read<Connection>("connection"))!.data
  assert.deepEqual([stored.webhookSecret, stored.pendingWebhookSecret], [secret, pendingSecret])
  assert.deepEqual(core.acks.slice(-2), [{ secret, acknowledge: false }, { secret: pendingSecret, acknowledge: true }])
  core.secrets = { active: pendingSecret, pending: "" }
  await connections.refresh()
  stored = (await records.read<Connection>("connection"))!.data
  assert.deepEqual([stored.webhookSecret, stored.pendingWebhookSecret, stored.ready], [pendingSecret, "", true])
  assert.equal(stored.endpointId, endpointId)
})

test("the connection is sealed with the secret key; another key reads it as needing a reconnect", async () => {
  const { table, connections } = await connected()
  const raw = table.rows.get("connection")!.value
  assert.match(raw, /^v1:[A-Za-z0-9_-]+$/)
  assert.doesNotMatch(raw, /whsec_|tly_live_/)
  const other = new ConnectionService({ records: sealed(table, "z".repeat(32)), release: async () => release, publicUrl,
    api: fakeCore().api })
  assert.deepEqual([(await other.status()).state, (await other.status()).lastErr], ["warn", "connection_unreadable"])
  assert.equal(await other.available("USD"), null)
  await other.disconnect()
  assert.equal((await other.status()).state, "off")
  assert.equal((await connections.status()).state, "off")
  assert.throws(() => new SecretBox("short"), /secretKey/)
  assert.equal(new SecretBox(secretKey).open("connection", new SecretBox(secretKey).seal("connection", "x")), "x")
  assert.throws(() => new SecretBox(secretKey).open("pending_connect", new SecretBox(secretKey).seal("connection", "x")))
})

test("a connection of the other site is kept but unused; reconnecting replaces it, switching back restores it", async () => {
  const { core, flow, connections, site } = await connected()
  assert.equal((await connections.get())!.apiOrigin, "https://api.example.com")
  site.mode = "test"
  assert.equal(await connections.get(), null)
  assert.equal(await connections.available("USD"), null)
  assert.equal((await connections.status()).state, "off")
  core.calls.length = 0
  await connections.refresh()
  assert.deepEqual(core.calls, [])
  site.mode = "standard"
  assert.equal((await connections.status()).state, "ok")

  site.mode = "test"
  core.origins.length = 0
  const { url, state } = await startAndReturn(flow)
  assert.equal(url.origin, "https://app.test.example.com")
  // The other site's Store is not offered as the bound Store.
  assert.equal(url.searchParams.get("bound_store_id"), "")
  core.storeId = storeB
  assert.equal((await flow.complete(state, "pca1.code", "1")).result, "saved")
  assert.ok(core.origins.length > 0 && core.origins.every((origin) => origin === "https://api.test.example.com"))
  assert.deepEqual([(await connections.get())!.apiOrigin, (await connections.get())!.storeId],
    ["https://api.test.example.com", storeB])
  site.mode = "standard"
  assert.equal(await connections.get(), null)
  assert.equal((await connections.status()).state, "off")
})

test("the callback redirects a pending authorization and answers nothing pending with the expired page", async () => {
  const { flow } = setup()
  const { state } = await startAndReturn(flow)
  const controller = new TlyPayController({ flow } as unknown as TlyPayService)
  const call = async (returned: string) => {
    const output = { code: 0, headers: {} as Record<string, string>, body: "", redirect: "" }
    const res = {
      setHeader(name: string, value: string) { output.headers[name] = value; return this },
      status(code: number) { output.code = code; return this },
      send(body: string) { output.body = body; return this },
      redirect(code: number, url: string) { output.code = code; output.redirect = url },
    } as unknown as Response
    await controller.connectReturn(returned, "pca1.code", res)
    return output
  }
  const known = await call(state)
  assert.equal(known.code, 302)
  assert.deepEqual(Object.fromEntries(new URL(known.redirect).searchParams), { tly_popup: "1", tly_state: state,
    tly_code: "pca1.code" })
  assert.equal(known.body, "")

  // Completed, cancelled or disconnected: nothing is pending and the window is unknown.
  await flow.complete(state, "", "1")
  const ended = await call(state)
  assert.equal(ended.code, 200)
  assert.equal(ended.redirect, "")
  assert.match(ended.body, /This TLY Pay connection request expired\. Start the connection again in the Vendure Dashboard\./)
  const script = /<script>(.*)<\/script>/.exec(ended.body)?.[1] ?? ""
  assert.match(script, /"result":"connection_expired"/)
  assert.doesNotMatch(script, /setTimeout|location/)
  assert.deepEqual(ended.headers, {
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "Content-Type": "text/html; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": `default-src 'none'; script-src 'sha256-${createHash("sha256").update(script).digest("base64")}'; `
      + "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  })
})
