/**
 * Storefront helper for TLY Pay embedded checkout in a headless Vendure storefront.
 *
 * The storefront preloads the Checkout Widget when the checkout page opens, and after the customer
 * places the order (the Order is in `ArrangingPayment`) it calls the Shop API mutation
 * `createTlyPayPayment(returnUrl)` and passes the returned session to `open()`:
 * - Hosted session (the default checkout mode) -> the page goes to the Hosted Checkout URL, which shows
 *   a button back to the session's `returnUrl` once the Payment is paid.
 * - Embedded session -> the Widget opens over the page with `open({ paymentId, onClose })`. A close
 *   with a paid status goes to the session's `returnUrl`; any other close resolves `closed`, so the
 *   storefront shows a notice and keeps the checkout usable (calling the mutation again returns the
 *   same Payment). When the Widget cannot load or open within the packaged deadline, or an older
 *   Widget rejects `onClose`, the customer continues on the Hosted URL of the same Payment.
 *
 * Loader invariants (shared with the WooCommerce plugin): the UMD Widget assigns a new
 * `window.CryptoPay` on every execution. Only a v1 API produced by the current attempt is adopted; a
 * foreign global fails closed, and a failed or stale execution restores the owned API or removes the
 * global, so a later attempt can always load again in this document.
 */

/** `createTlyPayPayment` result of the Shop API. */
export type TlyPaySession = {
  paymentId: string
  checkoutMode: string
  hostedUrl: string
  returnUrl: string | null
  widgetScriptUrl: string
  widgetActionTimeoutSecs: number
  paidStatuses: string[]
}

/**
 * `tlyPayCheckout.icons` entry of the Shop API: one coin icon shown beside the title, already limited to
 * the coins the merchant chose and in display order. `label` is the image's text alternative.
 */
export type TlyPayCheckoutIcon = { mark: string; label: string; iconUrl: string }

/**
 * The payment method row of `tlyPayCheckout`, as the merchant set it up under Settings > Checkout
 * appearance: `title` (the name of the Vendure payment method, plain text), the `icons` beside it and,
 * when the merchant shows it, the `coinNames` sentence under it (null otherwise: render no element).
 * Render `title` and `coinNames` as text, never as HTML.
 */
export type TlyPayCheckoutRow = { title: string; coinNames: string | null; icons: TlyPayCheckoutIcon[] }

export type OpenOutcome = "paid" | "closed" | "hosted"

type WidgetApi = {
  contractVersion: number
  open(options: { paymentId: string; onClose: (outcome?: { paymentStatus?: unknown }) => void }): unknown
  close(): void
}

/** The parts of `window` the helper uses; tests pass a fake. */
export type HelperWindow = {
  CryptoPay?: unknown
  document: { head: { appendChild(node: unknown): unknown }; createElement(tag: "script"): ScriptElement }
  location: { assign(url: string): void }
  setTimeout(handler: () => void, ms: number): number
  clearTimeout(id: number): void
}

type ScriptElement = {
  src: string
  async: boolean
  referrerPolicy: string
  onload: (() => void) | null
  onerror: (() => void) | null
  remove(): void
}

const validWidget = (candidate: unknown): candidate is WidgetApi => {
  const api = candidate as Partial<WidgetApi> | null | undefined
  return !!api && api.contractVersion === 1 && typeof api.open === "function" && typeof api.close === "function"
}

/**
 * One loader per document for the packaged Widget script. `preload()` never rejects; `open()` follows
 * the session's checkout mode as described in the module comment.
 */
export function createTlyPayCheckout(config: { scriptUrl: string; timeoutSecs: number },
  win: HelperWindow = globalThis as unknown as HelperWindow) {
  const timeoutMs = config.timeoutSecs * 1000
  let widget: WidgetApi | null = null
  let pending: { promise: Promise<WidgetApi> } | null = null
  let openSeq = 0

  const settleGlobal = () => {
    if (widget) win.CryptoPay = widget
    else delete win.CryptoPay
  }

  function load(): Promise<WidgetApi> {
    if (widget) return Promise.resolve(widget)
    if (pending) return pending.promise
    if (win.CryptoPay !== undefined) return Promise.reject(new Error("Widget namespace is in use"))
    const script = win.document.createElement("script")
    const attempt: { promise: Promise<WidgetApi>; timer: number } = { promise: Promise.resolve(null as never), timer: 0 }
    attempt.promise = new Promise<WidgetApi>((resolve, reject) => {
      const fail = (error: Error) => {
        win.clearTimeout(attempt.timer)
        script.remove()
        pending = null
        settleGlobal()
        reject(error)
      }
      attempt.timer = win.setTimeout(() => {
        if (pending === attempt) fail(new Error("Widget timeout"))
      }, timeoutMs)
      script.src = config.scriptUrl
      script.async = true
      script.referrerPolicy = "no-referrer"
      script.onload = () => {
        if (pending !== attempt) {
          settleGlobal()
          return
        }
        win.clearTimeout(attempt.timer)
        const candidate = win.CryptoPay
        if (!validWidget(candidate)) {
          delete win.CryptoPay
          script.remove()
          pending = null
          reject(new Error("Widget contract is unavailable"))
          return
        }
        widget = candidate
        pending = null
        resolve(candidate)
      }
      script.onerror = () => {
        if (pending === attempt) fail(new Error("Widget load failed"))
      }
    })
    pending = attempt
    win.document.head.appendChild(script)
    return attempt.promise
  }

  /** Opens one Payment; resolves with the close status, rejects when it cannot load, open or mount in time. */
  function openWidget(paymentId: string): Promise<string | null> {
    const seq = ++openSeq
    return new Promise((resolve, reject) => {
      let expired = false
      let closed = false
      const timer = win.setTimeout(() => {
        expired = true
        if (seq === openSeq && widget) widget.close()
        reject(new Error("Widget open timeout"))
      }, timeoutMs)
      const onClose = (outcome?: { paymentStatus?: unknown }) => {
        if (closed || expired) return
        closed = true
        resolve(outcome && typeof outcome.paymentStatus === "string" ? outcome.paymentStatus : null)
      }
      load()
        .then((api) => api.open({ paymentId, onClose }))
        .then(() => {
          if (expired) {
            if (seq === openSeq && widget) widget.close()
            return
          }
          win.clearTimeout(timer)
        }, (error: unknown) => {
          win.clearTimeout(timer)
          if (!expired) reject(error)
        })
    })
  }

  return {
    /** Preloads the Widget on checkout page entry; placing the order retries and falls back to Hosted. */
    preload(): Promise<void> {
      return load().then(() => undefined, () => undefined)
    },

    /** Continues the customer's payment of a `createTlyPayPayment` session. */
    async open(session: TlyPaySession): Promise<OpenOutcome> {
      if (session.checkoutMode !== "embedded" || session.returnUrl === null) {
        win.location.assign(session.hostedUrl)
        return "hosted"
      }
      let status: string | null
      try {
        status = await openWidget(session.paymentId)
      } catch {
        win.location.assign(session.hostedUrl)
        return "hosted"
      }
      if (status !== null && session.paidStatuses.includes(status)) {
        win.location.assign(session.returnUrl)
        return "paid"
      }
      return "closed"
    },
  }
}
