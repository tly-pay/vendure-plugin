import assert from "node:assert/strict"
import { test } from "node:test"
import { createTlyPayCheckout, HelperWindow, TlyPaySession } from "../src/storefront/checkout.mjs"

const session: TlyPaySession = {
  paymentId: "c0123456789abcdefghijo", checkoutMode: "embedded", hostedUrl: "https://pay.example.com/#payment_id=c0123456789abcdefghijo",
  returnUrl: "https://shop.example.com/order/1", widgetScriptUrl: "https://pay.example.com/widget/crypto-pay.js",
  widgetActionTimeoutSecs: 15, paidStatuses: ["paid", "overpaid"],
}

type FakeScript = { src: string; onload: (() => void) | null; onerror: (() => void) | null; removed: boolean }

/** A document whose script loads run the given behavior; timers are manual. */
function fakeWindow(onScript: (win: HelperWindow & { CryptoPay?: unknown }, script: FakeScript) => void) {
  const timers = new Map<number, () => void>()
  let next = 1
  const assigned: string[] = []
  const scripts: FakeScript[] = []
  const win: HelperWindow & { CryptoPay?: unknown } = {
    document: {
      head: { appendChild(node: unknown) { scripts.push(node as FakeScript); queueMicrotask(() => onScript(win, node as FakeScript)); return node } },
      createElement: () => ({ src: "", async: false, referrerPolicy: "", onload: null, onerror: null, removed: false,
        remove() { (this as FakeScript).removed = true } }) as never,
    },
    location: { assign: (url: string) => { assigned.push(url) } },
    setTimeout: (handler: () => void) => { const id = next++; timers.set(id, handler); return id },
    clearTimeout: (id: number) => { timers.delete(id) },
  }
  return { win, assigned, scripts, fireTimers: () => { for (const [id, handler] of [...timers]) { timers.delete(id); handler() } } }
}

function widget(onOpen: (options: { onClose: (outcome?: { paymentStatus?: unknown }) => void }) => unknown) {
  return { contractVersion: 1, open: onOpen, close() {} }
}

const flush = () => new Promise((resolve) => setImmediate(resolve))

test("a hosted session goes to the Hosted URL without loading the Widget", async () => {
  const fake = fakeWindow(() => { throw new Error("no script expected") })
  const checkout = createTlyPayCheckout({ scriptUrl: session.widgetScriptUrl, timeoutSecs: 15 }, fake.win)
  assert.equal(await checkout.open({ ...session, checkoutMode: "hosted", returnUrl: null }), "hosted")
  assert.deepEqual(fake.assigned, [session.hostedUrl])
  assert.equal(fake.scripts.length, 0)
})

test("a paid close goes to the return page; another close keeps the checkout and reuses the loaded Widget", async () => {
  let close: ((outcome?: { paymentStatus?: unknown }) => void) | undefined
  const fake = fakeWindow((win, script) => {
    win.CryptoPay = widget(({ onClose }) => { close = onClose; return Promise.resolve() })
    script.onload?.()
  })
  const checkout = createTlyPayCheckout({ scriptUrl: session.widgetScriptUrl, timeoutSecs: 15 }, fake.win)
  await checkout.preload()
  assert.equal(fake.scripts[0]!.src, session.widgetScriptUrl)
  const first = checkout.open(session)
  await flush()
  close!({ paymentStatus: "expired" })
  assert.equal(await first, "closed")
  assert.deepEqual(fake.assigned, [])
  const second = checkout.open(session)
  await flush()
  close!({ paymentStatus: "paid" })
  assert.equal(await second, "paid")
  assert.deepEqual(fake.assigned, [session.returnUrl])
  assert.equal(fake.scripts.length, 1)
})

test("a Widget that cannot load, a foreign global or an open timeout falls back to Hosted", async () => {
  const failing = fakeWindow((_win, script) => script.onerror?.())
  const checkout = createTlyPayCheckout({ scriptUrl: session.widgetScriptUrl, timeoutSecs: 15 }, failing.win)
  assert.equal(await checkout.open(session), "hosted")
  assert.deepEqual(failing.assigned, [session.hostedUrl])
  assert.equal(failing.scripts[0]!.removed, true)
  assert.equal("CryptoPay" in failing.win, false)

  const foreign = fakeWindow(() => undefined)
  foreign.win.CryptoPay = { contractVersion: 0 }
  assert.equal(await createTlyPayCheckout({ scriptUrl: session.widgetScriptUrl, timeoutSecs: 15 }, foreign.win).open(session), "hosted")
  assert.equal(foreign.scripts.length, 0)

  const invalid = fakeWindow((win, script) => { win.CryptoPay = { contractVersion: 2 }; script.onload?.() })
  assert.equal(await createTlyPayCheckout({ scriptUrl: session.widgetScriptUrl, timeoutSecs: 15 }, invalid.win).open(session), "hosted")
  assert.equal("CryptoPay" in invalid.win, false)

  const hanging = fakeWindow(() => undefined)
  const pending = createTlyPayCheckout({ scriptUrl: session.widgetScriptUrl, timeoutSecs: 15 }, hanging.win).open(session)
  await flush()
  hanging.fireTimers()
  assert.equal(await pending, "hosted")
  assert.deepEqual(hanging.assigned, [session.hostedUrl])
})

test("an older Widget that rejects onClose continues on Hosted", async () => {
  const fake = fakeWindow((win, script) => {
    win.CryptoPay = widget(() => Promise.reject(new Error("unknown option onClose")))
    script.onload?.()
  })
  assert.equal(await createTlyPayCheckout({ scriptUrl: session.widgetScriptUrl, timeoutSecs: 15 }, fake.win).open(session), "hosted")
})
