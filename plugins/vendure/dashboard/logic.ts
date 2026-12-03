/**
 * Dashboard logic without React or Dashboard globals: the popup relay of the account connection,
 * callback parameters, status mapping and links. The consent page is cross-origin and its pages send
 * Cross-Origin-Opener-Policy, which severs `window.opener` in the popup. The popup therefore completes
 * the connection on the Dashboard origin itself and relays the result to the tab that opened it
 * through BroadcastChannel and a localStorage write, then tries to close. The same policy hides the
 * popup state from the tab (`popup.closed` turns true while it is still open), so the tab only waits
 * for the relayed result. When the browser blocks the popup, the same flow runs in the current tab. A return
 * with nothing pending relays `connection_expired` the same way from the callback's own page, which repeats
 * the names below (`src/connect-flow.ts`).
 */
export const WINDOW_NAME = "tly-pay-connect"
export const CHANNEL = "tly-pay-connect"
export const STORAGE_KEY = "tly-pay-connect-result"
export const RESULT_TYPE = "tly-pay-connect-result"
/** Popup size of the consent page, as in the WooCommerce and Shopware plugins. */
export const POPUP_FEATURES = "popup,width=520,height=720"
/** Rows per page of the Orders view, as in the WooCommerce plugin. */
export const PAGE_SIZE = 20

const STATE = /^[A-Za-z0-9_-]{43}$/
const CODE = /^[a-z0-9_]{1,64}$/

/** Results shown as success; the rest are errors except the informational ones. */
export const SUCCESS_RESULTS = ["saved", "disconnected", "checkout_mode_saved", "checkout_icons_saved",
  "checkout_icons_synced", "site_saved", "reconcile_scheduled", "payment_method_created"]
export const INFO_RESULTS = ["connection_cancelled"]

export type ConnectWindow = {
  name: string
  closed?: boolean
  open(url: string, target: string, features: string): ConnectWindow | null
  location: { href: string; assign(url: string): void }
  focus?(): void
  close(): void
  localStorage: { setItem(key: string, value: string): void }
  BroadcastChannel?: new (name: string) => { postMessage(message: unknown): void; close(): void; onmessage: ((event: { data: unknown }) => void) | null }
  addEventListener(type: "storage", listener: (event: { key: string | null; newValue: string | null }) => void): void
  removeEventListener(type: "storage", listener: (event: { key: string | null; newValue: string | null }) => void): void
}

export type ReturnParams =
  | { popup: boolean; result: string }
  | { popup: boolean; state: string; code: string }

export type RelayedResult = { result: string; retry: string }

/** Opens an empty popup synchronously from the click; null when the browser blocks it. */
export function openPopup(win: ConnectWindow): ConnectWindow | null {
  try {
    return win.open("", WINDOW_NAME, POPUP_FEATURES) ?? null
  } catch {
    return null
  }
}

/** Sends the popup to the consent page, or this tab when no popup is open. */
export function navigate(win: ConnectWindow, popup: ConnectWindow | null, url: string): "popup" | "page" {
  if (popup !== null && !popup.closed) {
    popup.location.href = url
    popup.focus?.()
    return "popup"
  }
  win.location.assign(url)
  return "page"
}

/** Reads the return of `/tly-pay/connect/return` from the page query; null when there is none. */
export function returnParams(search: string): ReturnParams | null {
  const query = new URLSearchParams(search)
  const value = (key: string) => query.get(key) ?? ""
  const popup = value("tly_popup") === "1"
  if (CODE.test(value("tly_result"))) return { popup, result: value("tly_result") }
  if (!STATE.test(value("tly_state"))) return null
  return { popup, state: value("tly_state"), code: value("tly_code") }
}

/** Relays a result from the popup and tries to close it; true when the window stays open. */
export function relay(win: ConnectWindow, message: RelayedResult): boolean {
  const payload = { ...message, type: RESULT_TYPE }
  try {
    if (win.BroadcastChannel) {
      const channel = new win.BroadcastChannel(CHANNEL)
      channel.postMessage(payload)
      channel.close()
    }
  } catch {
    // The storage relay below still reaches the tab.
  }
  try {
    win.localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...payload, at: Date.now() }))
  } catch {
    // The popup shows the result itself.
  }
  try {
    win.close()
  } catch {
    // The page keeps showing the result when closing is refused.
  }
  return !win.closed
}

/** Calls `handler` with each relayed result; returns the function that stops listening. */
export function listen(win: ConnectWindow, handler: (message: RelayedResult) => void): () => void {
  const accept = (message: unknown) => {
    const value = message as Partial<RelayedResult & { type: string }> | null
    if (value && value.type === RESULT_TYPE && CODE.test(value.result ?? "")) {
      handler({ result: value.result as string, retry: typeof value.retry === "string" && STATE.test(value.retry) ? value.retry : "" })
    }
  }
  let channel: InstanceType<NonNullable<ConnectWindow["BroadcastChannel"]>> | null = null
  if (win.BroadcastChannel) {
    channel = new win.BroadcastChannel(CHANNEL)
    channel.onmessage = (event) => accept(event.data)
  }
  const onStorage = (event: { key: string | null; newValue: string | null }) => {
    if (event.key !== STORAGE_KEY || !event.newValue) return
    try { accept(JSON.parse(event.newValue)) } catch { /* Ignore foreign storage values. */ }
  }
  win.addEventListener("storage", onStorage)
  return () => {
    channel?.close()
    win.removeEventListener("storage", onStorage)
  }
}

export function resultTone(result: string): "success" | "info" | "error" {
  if (SUCCESS_RESULTS.includes(result)) return "success"
  return INFO_RESULTS.includes(result) ? "info" : "error"
}

/**
 * A checkout icon option of the Checkout appearance panel, as the Admin API lists them: in the order
 * checkout shows the icons, with whether the TLY Pay Store accepts the coin now.
 */
export type IconOption = { mark: string; label: string; iconUrl: string; accepted: boolean }

/** The checkout icon selection after checking or unchecking one coin tile. */
export function toggleMark(selected: string[], mark: string, checked: boolean): string[] {
  if (!checked) return selected.filter((value) => value !== mark)
  return selected.includes(mark) ? selected : [...selected, mark]
}

/** Whether two checkout icon selections hold the same marks; their order does not matter. */
export function sameMarks(a: string[], b: string[]): boolean {
  const set = new Set(a)
  return set.size === new Set(b).size && b.every((mark) => set.has(mark))
}

/** The icons checkout shows for a selection: every selected option, accepted or not, in option order. */
export function shownIcons(options: IconOption[], selected: string[]): IconOption[] {
  return options.filter((option) => selected.includes(option.mark))
}

/**
 * The one note under the coin tiles: the selected coins the Store does not accept, named by their
 * labels; that no icon is selected; or none.
 */
export function selectionNote(options: IconOption[], selected: string[]):
  { kind: "unaccepted"; labels: string[] } | { kind: "none" } | null {
  const shown = shownIcons(options, selected)
  if (shown.length === 0) return { kind: "none" }
  const labels = shown.filter((option) => !option.accepted).map((option) => option.label)
  return labels.length > 0 ? { kind: "unaccepted", labels } : null
}

/**
 * The labels the coin names sentence lists. It always agrees with the icons: the icons shown, or the
 * coins the Store accepts while no icon is selected; empty when the Store accepts none either.
 */
export function coinNameLabels(options: IconOption[], selected: string[]): string[] {
  const shown = shownIcons(options, selected)
  return (shown.length > 0 ? shown : options.filter((option) => option.accepted)).map((option) => option.label)
}

/** Joins labels with the list format of a locale: "USDT and USDC", "USDT, USDC, and DAI" in English. */
export function listText(labels: string[], locale: string): string {
  const join = (tag: string) => new Intl.ListFormat(tag, { style: "long", type: "conjunction" }).format(labels)
  try {
    return join(locale.replace(/_/g, "-"))
  } catch {
    return join("en")
  }
}

/** Badge tone of an Orders row: the creation state until a Payment exists, then its status. */
export function rowBadge(state: string, status: string | null): { key: string; tone: "ok" | "pending" | "warn" | "off" | "muted" } {
  if (state === "creating") return { key: "creating", tone: "warn" }
  if (state === "failed") return { key: "creation_failed", tone: "warn" }
  return statusBadge(status ?? "open")
}

export function statusBadge(status: string): { key: string; tone: "ok" | "pending" | "warn" | "off" | "muted" } {
  switch (status) {
    case "paid": return { key: status, tone: "ok" }
    case "partially_paid":
    case "overpaid":
    case "review_required": return { key: status, tone: "pending" }
    case "expired":
    case "cancelled": return { key: status, tone: "muted" }
    default: return { key: "open", tone: "off" }
  }
}

/**
 * The header action of the TLY Pay page: Connect TLY Pay until the store is connected (as the
 * WooCommerce onboarding banner and the Medusa page header do), then Open TLY Pay account when the
 * release packages an app Origin; nothing while the status is unknown.
 */
export function headerAction(status: { connected: boolean; consoleOrigin: string } | null): "connect" | "account" | null {
  if (status === null) return null
  if (!status.connected) return "connect"
  return status.consoleOrigin === "" ? null : "account"
}

/** Deep link to the Payment detail in the TLY Pay app, or "" without a packaged app Origin. */
export function paymentUrl(consoleOrigin: string, paymentId: string): string {
  return consoleOrigin === "" ? "" : `${consoleOrigin}/payments/detail?resource=payments&ref=${encodeURIComponent(paymentId)}`
}

export const ORDER_FILTERS = ["all", "open", "paid", "attention", "closed", "creating"] as const
