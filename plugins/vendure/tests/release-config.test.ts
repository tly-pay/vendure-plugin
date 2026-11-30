import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { loadReleaseConfig, RELEASE_CONFIG_FILE, siteMode, siteRelease, widgetScriptUrl } from "../src/release-config"

/** The production release constants of the shared TLY_PAY_* packaging names. */
const env = {
  TLY_PAY_CONSOLE_ORIGIN: "https://app.tlypay.com", TLY_PAY_API_ORIGIN: "https://api.tlypay.com",
  TLY_PAY_WIDGET_ORIGIN: "https://pay.tlypay.com", TLY_PAY_CONNECTION_TTL_SECS: "300",
  TLY_PAY_PAYMENT_RECOVERY_DELAY_SECS: "120", TLY_PAY_WIDGET_ACTION_TIMEOUT_SECS: "15",
  TLY_PAY_API_TIMEOUT_SECS: "15", TLY_PAY_API_MAX_RESPONSE_BYTES: "65536", TLY_PAY_WEBHOOK_TOLERANCE_SECS: "300",
  TLY_PAY_RECOVERY_BATCH_SIZE: "50",
}
/** The standard site from the environment and the shared test site from release/test-site.json. */
const valid = {
  consoleOrigin: "https://app.tlypay.com", apiOrigin: "https://api.tlypay.com", widgetOrigin: "https://pay.tlypay.com",
  testConsoleOrigin: "https://app.ltypay.com", testApiOrigin: "https://api.ltypay.com",
  testWidgetOrigin: "https://pay.ltypay.com", connectionTtlSecs: 300, paymentRecoveryDelaySecs: 120, widgetActionTimeoutSecs: 15, apiTimeoutSecs: 15,
  apiMaxResponseBytes: 65536, webhookToleranceSecs: 300, recoveryBatchSize: 50,
}
const writer = join(__dirname, "../tools/write-release-config.mjs")

function packageRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "tly-vendure-release-"))
  mkdirSync(join(root, "dist"))
  return root
}

function write(root: string, values: Record<string, string>, testSite?: string): void {
  execFileSync(process.execPath, [writer, root, ...(testSite === undefined ? [] : [testSite])],
    { env: { PATH: process.env.PATH, ...values }, stdio: "pipe" })
}

test("packaging writes the acceptance release constants that the runtime reads back", (t) => {
  const root = packageRoot()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  write(root, env)
  const release = loadReleaseConfig(join(root, "dist"))
  assert.deepEqual(release, valid)
  assert.equal(widgetScriptUrl(release!), "https://pay.tlypay.com/widget/crypto-pay.js")
  for (const [name, bounds] of [["TLY_PAY_CONNECTION_TTL_SECS", ["60", "3600"]],
    ["TLY_PAY_PAYMENT_RECOVERY_DELAY_SECS", ["30", "86400"]], ["TLY_PAY_WIDGET_ACTION_TIMEOUT_SECS", ["5", "120"]]] as const) {
    for (const value of bounds) {
      write(root, { ...env, [name]: value })
      assert.ok(loadReleaseConfig(join(root, "dist")))
    }
  }
})

test("packaging fails on missing or invalid release constants", (t) => {
  const root = packageRoot()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const values of [
    { ...env, TLY_PAY_CONSOLE_ORIGIN: undefined },
    { ...env, TLY_PAY_WIDGET_ORIGIN: "http://pay.example.com" },
    { ...env, TLY_PAY_WIDGET_ORIGIN: "https://pay.example.com/checkout" },
    { ...env, TLY_PAY_WIDGET_ORIGIN: "https://localhost" },
    { ...env, TLY_PAY_CONSOLE_ORIGIN: "https://app.example.com:8443" },
    { ...env, TLY_PAY_API_ORIGIN: "https://203.0.113.10" },
    { ...env, TLY_PAY_API_ORIGIN: "https://api.example.com/" },
    { ...env, TLY_PAY_CONNECTION_TTL_SECS: "59" },
    { ...env, TLY_PAY_CONNECTION_TTL_SECS: "3601" },
    { ...env, TLY_PAY_PAYMENT_RECOVERY_DELAY_SECS: "29" },
    { ...env, TLY_PAY_PAYMENT_RECOVERY_DELAY_SECS: "86401" },
    { ...env, TLY_PAY_WIDGET_ACTION_TIMEOUT_SECS: "4" },
    { ...env, TLY_PAY_WIDGET_ACTION_TIMEOUT_SECS: "121" },
    { ...env, TLY_PAY_API_TIMEOUT_SECS: "0" },
    { ...env, TLY_PAY_API_MAX_RESPONSE_BYTES: "1.5" },
    { ...env, TLY_PAY_WEBHOOK_TOLERANCE_SECS: "3601" },
    { ...env, TLY_PAY_RECOVERY_BATCH_SIZE: "101" },
  ]) {
    const defined = Object.fromEntries(Object.entries(values).filter((entry): entry is [string, string] => entry[1] !== undefined))
    assert.throws(() => write(root, defined))
  }
  assert.equal(loadReleaseConfig(join(root, "dist")), null)
})

test("runtime fails closed on a missing or invalid release file", (t) => {
  const root = packageRoot()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, "dist")
  assert.equal(loadReleaseConfig(dir), null)
  for (const value of [
    { ...valid, recoveryBatchSize: undefined },
    { ...valid, extra: 1 },
    { ...valid, apiOrigin: "http://api.example.com" },
    { ...valid, testApiOrigin: "https://api.example.com/v1" },
    { ...valid, testWidgetOrigin: undefined },
    { ...valid, widgetOrigin: "https://pay.example.com:8443" },
    { ...valid, connectionTtlSecs: 30 },
    { ...valid, widgetActionTimeoutSecs: 1.5 },
  ]) {
    writeFileSync(join(dir, RELEASE_CONFIG_FILE), JSON.stringify(value))
    assert.equal(loadReleaseConfig(dir), null)
  }
})

test("packaging takes the test site only from release/test-site.json and rejects a broken file", (t) => {
  const root = packageRoot()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  // Environment values never replace the fixed test site.
  write(root, { ...env, TLY_PAY_TEST_API_ORIGIN: "https://api.example.com" })
  assert.equal(loadReleaseConfig(join(root, "dist"))!.testApiOrigin, "https://api.ltypay.com")
  const site = { api_origin: "https://api.ltypay.com", console_origin: "https://app.ltypay.com",
    widget_origin: "https://pay.ltypay.com" }
  const file = join(root, "test-site.json")
  for (const broken of ["not json", JSON.stringify([]), JSON.stringify({ ...site, widget_origin: undefined }),
    JSON.stringify({ ...site, extra: "https://x.example.com" }), JSON.stringify({ ...site, api_origin: "http://api.ltypay.com" }),
    JSON.stringify({ ...site, console_origin: "https://app.ltypay.com/connect" }),
    JSON.stringify({ ...site, widget_origin: "https://203.0.113.10" })]) {
    rmSync(join(root, "dist", RELEASE_CONFIG_FILE), { force: true })
    writeFileSync(file, broken)
    assert.throws(() => write(root, env, file), /release\/test-site\.json/)
    assert.equal(loadReleaseConfig(join(root, "dist")), null)
  }
  assert.throws(() => write(root, env, join(root, "missing.json")), /release\/test-site\.json/)
})

test("the stored site selects the Origins: standard by default and for unknown values, test on request", () => {
  for (const value of [undefined, null, "", "custom", "TEST", 1]) assert.equal(siteMode(value), "standard")
  assert.equal(siteMode("test"), "test")
  assert.deepEqual(siteRelease(valid, "standard"), valid)
  const test = siteRelease(valid, "test")
  assert.deepEqual([test.consoleOrigin, test.apiOrigin, test.widgetOrigin],
    ["https://app.ltypay.com", "https://api.ltypay.com", "https://pay.ltypay.com"])
  assert.equal(widgetScriptUrl(test), "https://pay.ltypay.com/widget/crypto-pay.js")
  assert.equal(test.connectionTtlSecs, valid.connectionTtlSecs)
})
