import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { runInNewContext } from "node:vm"
import * as logic from "../dashboard/logic"
import {
  CHANNEL, coinNameLabels, ConnectWindow, headerAction, IconOption, listen, listText, navigate, openPopup, paymentUrl, relay, RelayedResult,
  resultTone, returnParams, rowBadge, sameMarks, selectionNote, shownIcons, statusBadge, STORAGE_KEY, toggleMark, WINDOW_NAME,
} from "../dashboard/logic"
import { expiredReturnPage } from "../src/connect-flow"

/** Windows of one origin sharing BroadcastChannel and storage events. */
function browser() {
  const channels = new Set<{ name: string; onmessage: ((event: { data: unknown }) => void) | null }>()
  const storageListeners = new Set<(event: { key: string | null; newValue: string | null }) => void>()
  class Channel {
    onmessage: ((event: { data: unknown }) => void) | null = null
    constructor(readonly name: string) { channels.add(this) }
    postMessage(data: unknown) { for (const channel of channels) if (channel !== this && channel.name === this.name) channel.onmessage?.({ data }) }
    close() { channels.delete(this) }
  }
  const make = (name: string, blockPopups = false): ConnectWindow & { assigned: string[]; opened: ConnectWindow[] } => {
    const win: ConnectWindow & { assigned: string[]; opened: ConnectWindow[] } = {
      name, closed: false, assigned: [], opened: [],
      open(_url, target) {
        if (blockPopups) return null
        const popup = make(target)
        win.opened.push(popup)
        return popup
      },
      location: { href: "", assign(url) { win.assigned.push(url) } },
      focus() {},
      close() { win.closed = true },
      localStorage: { setItem(key, value) { for (const listener of storageListeners) listener({ key, newValue: value }) } },
      BroadcastChannel: Channel as never,
      addEventListener(_type, listener) { storageListeners.add(listener) },
      removeEventListener(_type, listener) { storageListeners.delete(listener) },
    }
    return win
  }
  return { make }
}

test("the popup opens synchronously and a blocked popup continues in the current tab", () => {
  const { make } = browser()
  const tab = make("")
  const popup = openPopup(tab)
  assert.ok(popup)
  assert.equal(popup.name, WINDOW_NAME)
  assert.equal(navigate(tab, popup, "https://app.example.com/connect/vendure?state=x"), "popup")
  assert.equal(popup.location.href, "https://app.example.com/connect/vendure?state=x")
  const blocked = make("", true)
  assert.equal(navigate(blocked, openPopup(blocked), "https://app.example.com/connect/vendure"), "page")
  assert.deepEqual(blocked.assigned, ["https://app.example.com/connect/vendure"])
})

test("the popup relays its result to the opener tab, which stops listening when asked", () => {
  const { make } = browser()
  const tab = make("")
  const received: RelayedResult[] = []
  const stop = listen(tab, (message) => received.push(message))
  const popup = make(WINDOW_NAME)
  const state = "s".repeat(43)
  assert.equal(relay(popup, { result: "upstream_unavailable", retry: state }), false)
  assert.equal(popup.closed, true)
  // BroadcastChannel and the storage event both arrive; the page applies the same result twice idempotently.
  assert.deepEqual(received[0], { result: "upstream_unavailable", retry: state })
  assert.ok(received.every((message) => message.result === "upstream_unavailable"))
  stop()
  relay(make(WINDOW_NAME), { result: "saved", retry: "" })
  assert.ok(received.every((message) => message.result === "upstream_unavailable"))
  assert.equal(CHANNEL, "tly-pay-connect")
  assert.equal(STORAGE_KEY, "tly-pay-connect-result")
})

test("foreign or malformed relay messages are ignored", () => {
  const { make } = browser()
  const tab = make("")
  const received: RelayedResult[] = []
  listen(tab, (message) => received.push(message))
  tab.localStorage.setItem(STORAGE_KEY, "not json")
  tab.localStorage.setItem(STORAGE_KEY, JSON.stringify({ type: "other", result: "saved" }))
  tab.localStorage.setItem(STORAGE_KEY, JSON.stringify({ type: "tly-pay-connect-result", result: "<script>" }))
  assert.deepEqual(received, [])
})

test("a popup reported closed by the opener policy leaves the tab waiting for its relayed result", () => {
  const { make } = browser()
  const tab = make("")
  const received: RelayedResult[] = []
  listen(tab, (message) => received.push(message))
  const popup = openPopup(tab)
  assert.ok(popup)
  assert.equal(navigate(tab, popup, "https://app.example.com/connect/vendure?state=x"), "popup")
  // Cross-Origin-Opener-Policy makes the handle report closed while the window is still open.
  popup.closed = true
  assert.deepEqual(received, [])
  assert.deepEqual(tab.assigned, [])
  relay(make(WINDOW_NAME), { result: "saved", retry: "" })
  assert.deepEqual(received[0], { result: "saved", retry: "" })
  // Nothing watches the popup, and the page offers no "closed" state that would replace the waiting note.
  assert.equal("watchClosed" in logic, false)
  const source = (name: string) => readFileSync(join(__dirname, "../dashboard", name), "utf8")
  assert.doesNotMatch(source("use-connect.ts"), /\.closed|"closed"|setInterval/)
  for (const view of ["settings.tsx", "banner.tsx"]) {
    assert.doesNotMatch(source(view), /phase === "closed"|was closed before/)
    assert.match(source(view), /phase === "waiting"/)
  }
})

test("callback parameters are read strictly", () => {
  const state = "a".repeat(43)
  assert.deepEqual(returnParams(`?tly_popup=1&tly_state=${state}&tly_code=pca1.x`), { popup: true, state, code: "pca1.x" })
  assert.deepEqual(returnParams("?tly_popup=0&tly_result=connection_expired"), { popup: false, result: "connection_expired" })
  assert.deepEqual(returnParams(`?tly_state=${state}`), { popup: false, state, code: "" })
  assert.equal(returnParams("?tly_state=short"), null)
  assert.equal(returnParams("?tly_result=Bad-Code"), null)
  assert.equal(returnParams("?tab=settings"), null)
})

test("status, result tones and Payment links follow the WooCommerce admin", () => {
  assert.deepEqual(rowBadge("creating", null), { key: "creating", tone: "warn" })
  assert.deepEqual(rowBadge("failed", null), { key: "creation_failed", tone: "warn" })
  assert.deepEqual(rowBadge("bound", null), { key: "open", tone: "off" })
  assert.deepEqual(rowBadge("bound", "paid"), { key: "paid", tone: "ok" })
  for (const status of ["partially_paid", "overpaid", "review_required"]) assert.equal(statusBadge(status).tone, "pending")
  for (const status of ["expired", "cancelled"]) assert.equal(statusBadge(status).tone, "muted")
  assert.equal(resultTone("saved"), "success")
  assert.equal(resultTone("connection_cancelled"), "info")
  assert.equal(resultTone("https_required"), "error")
  assert.equal(resultTone("site_saved"), "success")
  assert.equal(resultTone("site_invalid"), "error")
  assert.equal(resultTone("checkout_icons_saved"), "success")
  assert.equal(resultTone("checkout_icons_invalid"), "error")
  assert.equal(resultTone("checkout_icons_synced"), "success")
  // A failed Sync shows the connection check's own code as an error.
  assert.equal(resultTone("upstream_unavailable"), "error")
  assert.equal(paymentUrl("https://app.example.com", "c0123456789abcdefghijo"),
    "https://app.example.com/payments/detail?resource=payments&ref=c0123456789abcdefghijo")
  assert.equal(paymentUrl("", "c0123456789abcdefghijo"), "")
})

/** Options as the Admin API lists them for a Store that accepts USDT, USDC and LTC, with SOL also selected. */
const options: IconOption[] = [["usdt", true], ["usdc", true], ["dai", false], ["eth", false], ["btc", false], ["bnb", false],
  ["pol", false], ["trx", false], ["ltc", true], ["sol", false]].map(([mark, accepted]) => ({
  mark: mark as string, label: (mark as string).toUpperCase(), iconUrl: `/coins/${mark}.svg`, accepted: accepted as boolean }))

test("coin tiles toggle the selection and the preview shows the selected icons in catalog order", () => {
  const saved = ["usdc", "usdt"]
  const next = toggleMark(toggleMark(saved, "usdt", false), "dai", true)
  assert.deepEqual(next, ["usdc", "dai"])
  assert.deepEqual(toggleMark(next, "dai", true), ["usdc", "dai"])
  // Save changes is offered only while the selection differs from the saved one, in any order.
  assert.equal(sameMarks(toggleMark(toggleMark(saved, "usdt", false), "usdt", true), saved), true)
  assert.equal(sameMarks(["usdt", "usdc"], saved), true)
  assert.equal(sameMarks(next, saved), false)
  assert.equal(sameMarks([], []), true)
  // The preview row follows the unsaved selection: catalog order, accepted or not.
  assert.deepEqual(shownIcons(options, ["sol", "btc", "ltc", "usdt"]).map((option) => option.mark), ["usdt", "btc", "ltc", "sol"])
  assert.deepEqual(shownIcons(options, []), [])
})

test("the panel shows one note at most: unaccepted coins by name, no icons, or none", () => {
  assert.equal(selectionNote(options, ["usdt", "usdc", "ltc"]), null)
  assert.deepEqual(selectionNote(options, ["usdt", "dai"]), { kind: "unaccepted", labels: ["DAI"] })
  assert.deepEqual(selectionNote(options, ["sol", "usdt", "btc", "dai"]), { kind: "unaccepted", labels: ["DAI", "BTC", "SOL"] })
  assert.deepEqual(selectionNote(options, []), { kind: "none" })
  // The singular and the plural note name the coins as a list.
  assert.equal(listText(["DAI"], "en"), "DAI")
  assert.equal(listText(["DAI", "BTC"], "en"), "DAI and BTC")
  assert.equal(listText(["DAI", "BTC", "SOL"], "en"), "DAI, BTC, and SOL")
  assert.equal(listText(["DAI", "BTC"], "pt_BR"), "DAI e BTC")
  assert.equal(listText(["DAI", "BTC"], "not a locale"), "DAI and BTC")
})

test("the coin names sentence lists the icons shown, or the accepted coins without any", () => {
  assert.deepEqual(coinNameLabels(options, ["dai", "usdt"]), ["USDT", "DAI"])
  assert.deepEqual(coinNameLabels(options, []), ["USDT", "USDC", "LTC"])
  // A Store that accepts nothing leaves no label, which the panel words as the generic sentence.
  assert.deepEqual(coinNameLabels(options.map((option) => ({ ...option, accepted: false })), []), [])
})

test("the appearance panel is labelled as the default storefront look and takes its title from the payment method", () => {
  const source = (name: string) => readFileSync(join(__dirname, "../dashboard", name), "utf8")
  const panel = source("appearance.tsx")
  for (const copy of ["Checkout appearance", "Preview", "Default storefront look", "Accepted by your TLY Pay store",
    "Not enabled in your store yet", "No icons selected. Checkout shows the title without coin icons.", "Enable in TLY Pay",
    "Customize text", "Show coin names under the title", "Save changes", "Unsaved changes", "Sync with TLY Pay store",
    "Connect TLY Pay to choose checkout icons."]) {
    assert.ok(panel.includes(copy), copy)
  }
  // The preview is drawn in the Dashboard: no frame and no theme claim.
  assert.doesNotMatch(panel, /<iframe|Your site's theme/)
  // The title is Vendure's native payment method name: shown and linked, never a second field.
  assert.match(panel, /to=\{`\/payment-methods\/\$\{status\.paymentMethodId\}`\}/)
  assert.doesNotMatch(panel, /<input type="text"|maxLength|Use default/)
  // The old panel and its fixed default are gone.
  assert.doesNotMatch(source("settings.tsx"), /tly-pay-checkout-icons|saveCheckoutIcons/)
  assert.match(source("settings.tsx"), /<CheckoutAppearance status=\{status\}/)
  assert.doesNotMatch(source("api.ts"), /tlyPaySetCheckoutIcons/)
})

test("the page header offers Connect TLY Pay until the store is connected, then the TLY Pay account", () => {
  assert.equal(headerAction(null), null)
  assert.equal(headerAction({ connected: false, consoleOrigin: "https://app.example.com" }), "connect")
  assert.equal(headerAction({ connected: false, consoleOrigin: "" }), "connect")
  assert.equal(headerAction({ connected: true, consoleOrigin: "https://app.example.com" }), "account")
  assert.equal(headerAction({ connected: true, consoleOrigin: "" }), null)
})

test("the Orders tab has no Connect TLY Pay of its own: the page header is the one Connect action", () => {
  const orders = readFileSync(join(__dirname, "..", "dashboard", "orders.tsx"), "utf8")
  assert.ok(!orders.includes("Connect TLY Pay"), "the empty Orders list must not repeat the header's Connect TLY Pay")
})

test("the Orders table never widens the page: it scrolls in the Dashboard Table's container and Payment IDs wrap", () => {
  const orders = readFileSync(join(__dirname, "..", "dashboard", "orders.tsx"), "utf8")
  assert.ok(!/<table[\s>]/.test(orders), "use the Dashboard Table, whose container scrolls horizontally, not a bare <table>")
  assert.match(orders, /<TableCell className="whitespace-normal break-all"><PaymentLink /,
    "the Payment ID cell must let the ID wrap instead of keeping the Table cell's no-wrap")
})

test("the connect return trusts the server's tly_popup flag, not window.name (the app's opener policy clears it)", () => {
  const page = readFileSync(join(__dirname, "..", "dashboard", "page.tsx"), "utf8")
  assert.ok(!/window\.name\s*===/.test(page), "page.tsx must not decide the popup by window.name")
  assert.deepEqual(returnParams("?tly_popup=1&tly_result=connection_cancelled"), { popup: true, result: "connection_cancelled" })
})

test("a return with nothing pending relays connection_expired from the callback page; a tab keeps the message", () => {
  const { make } = browser()
  const tab = make("")
  const received: RelayedResult[] = []
  const stop = listen(tab, (message) => received.push(message))
  // The window TLY Pay returned to runs the callback's page; a tab that cannot close stays on it.
  const script = /<script>(.*)<\/script>/.exec(expiredReturnPage().html)?.[1] ?? ""
  const win = make("")
  let closeCalls = 0
  runInNewContext(script, {
    BroadcastChannel: win.BroadcastChannel,
    localStorage: win.localStorage,
    window: { close() { closeCalls += 1 } },
  })
  const expired = { result: "connection_expired", retry: "" }
  assert.deepEqual(received, [expired, expired])
  assert.equal(closeCalls, 1)
  assert.doesNotMatch(script, /setTimeout|location/)
  stop()
})
