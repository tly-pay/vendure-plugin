import { api } from "@vendure/dashboard"
import type { IconOption } from "./logic"

/** Admin API documents of the plugin; results are typed by hand to keep the extension self-contained. */

export type Asset = { symbol: string; name: string; networks: string[] }

export type Status = {
  connected: boolean
  state: "off" | "ok" | "pending" | "warn"
  displayName: string
  storeId: string
  currency: string
  merchantDomain: string
  paymentsReady: boolean
  paymentAssets: Asset[]
  lastErr: string
  unverified: boolean
  validatedAt: number
  webhookUrl: string
  releaseComplete: boolean
  consoleOrigin: string
  apiHost: string
  checkoutMode: string
  /** The selected marks, which may be none; every mark the Store accepts while never saved. */
  checkoutIcons: string[]
  /** Options in the order checkout shows the icons. */
  checkoutIconOptions: IconOption[]
  checkoutCoinNames: boolean
  /** Name of the Channel's TLY Pay payment method, or the default title without one. */
  checkoutTitle: string
  paymentMethodId: string | null
  siteMode: "standard" | "test"
  channelCurrency: string
  paymentMethod: "missing" | "disabled" | "no_checker" | "ready"
}

export type Result = { result: string; retry: boolean }

export type OrderRow = {
  id: string
  orderCode: string
  orderId: string | null
  orderState: string | null
  state: string
  status: string | null
  statusVersion: number
  amountRaw: string
  currency: string
  checkoutMode: string
  paymentId: string | null
  err: string | null
  settleErr: string | null
  settledAt: string | null
  createdAt: string
  updatedAt: string
}

export type OrderCounts = Record<"all" | "open" | "paid" | "attention" | "closed" | "creating", number>

export type OrderDetail = {
  row: OrderRow
  checkoutOrigin: string | null
  returnUrl: string | null
  clientRef: string | null
  live: { status: string; statusVersion: number; activatedAt: string | null; paymentExpiresAt: string; updatedAt: string } | null
  liveErr: string | null
  events: { eventId: string; status: string; statusVersion: number; occurredAt: string; receivedAt: string;
    outcome: string | null; processedAt: string | null }[]
}

const STATUS_FIELDS = `connected state displayName storeId currency merchantDomain paymentsReady
  paymentAssets { symbol name networks } lastErr unverified validatedAt webhookUrl releaseComplete consoleOrigin
  apiHost checkoutMode checkoutIcons checkoutIconOptions { mark label iconUrl accepted } checkoutCoinNames checkoutTitle
  paymentMethodId siteMode channelCurrency paymentMethod`
const ROW_FIELDS = `id orderCode orderId orderState state status statusVersion amountRaw currency checkoutMode paymentId
  err settleErr settledAt createdAt updatedAt`

export async function readStatus(): Promise<Status> {
  return (await api.query<{ tlyPayStatus: Status }>(`query TlyPayStatus { tlyPayStatus { ${STATUS_FIELDS} } }`)).tlyPayStatus
}

/** Rechecks the connection against TLY Pay first, as the Settings tab does when it opens. */
export async function checkStatus(): Promise<Status> {
  return (await api.mutate<{ tlyPayCheckConnection: Status }, Record<string, never>>(
    `mutation TlyPayCheck { tlyPayCheckConnection { ${STATUS_FIELDS} } }`, {})).tlyPayCheckConnection
}

export async function startConnect(adminUrl: string, popup: boolean): Promise<{ url: string | null; result: string }> {
  return (await api.mutate<{ tlyPayStartConnect: { url: string | null; result: string } }, { adminUrl: string; popup: boolean }>(
    `mutation TlyPayStart($adminUrl: String!, $popup: Boolean!) { tlyPayStartConnect(adminUrl: $adminUrl, popup: $popup) { url result } }`,
    { adminUrl, popup })).tlyPayStartConnect
}

export async function completeConnect(state: string, code: string): Promise<Result> {
  return (await api.mutate<{ tlyPayCompleteConnect: Result }, { state: string; code: string }>(
    `mutation TlyPayComplete($state: String!, $code: String!) { tlyPayCompleteConnect(state: $state, code: $code) { result retry } }`,
    { state, code })).tlyPayCompleteConnect
}

export async function retryConnect(state: string): Promise<Result> {
  return (await api.mutate<{ tlyPayRetryConnect: Result }, { state: string }>(
    `mutation TlyPayRetry($state: String!) { tlyPayRetryConnect(state: $state) { result retry } }`, { state })).tlyPayRetryConnect
}

export async function disconnect(): Promise<Result> {
  return (await api.mutate<{ tlyPayDisconnect: Result }, { confirm: boolean }>(
    `mutation TlyPayDisconnect($confirm: Boolean!) { tlyPayDisconnect(confirm: $confirm) { result retry } }`,
    { confirm: true })).tlyPayDisconnect
}

export async function saveCheckoutMode(mode: string): Promise<Result> {
  return (await api.mutate<{ tlyPaySetCheckoutMode: Result }, { mode: string }>(
    `mutation TlyPayMode($mode: String!) { tlyPaySetCheckoutMode(mode: $mode) { result retry } }`, { mode })).tlyPaySetCheckoutMode
}

/** Saves the Checkout appearance panel: the marks replace the selection exactly. */
export async function saveCheckoutAppearance(marks: string[], coinNames: boolean): Promise<Result> {
  return (await api.mutate<{ tlyPaySetCheckoutAppearance: Result }, { marks: string[]; coinNames: boolean }>(
    `mutation TlyPayAppearance($marks: [String!]!, $coinNames: Boolean!) {
      tlyPaySetCheckoutAppearance(marks: $marks, coinNames: $coinNames) { result retry } }`,
    { marks, coinNames })).tlyPaySetCheckoutAppearance
}

/** Rechecks the connection, then selects exactly the coins the TLY Pay Store accepts now. */
export async function syncCheckoutIcons(): Promise<Result> {
  return (await api.mutate<{ tlyPaySyncCheckoutIcons: Result }, Record<string, never>>(
    `mutation TlyPayIconsSync { tlyPaySyncCheckoutIcons { result retry } }`, {})).tlyPaySyncCheckoutIcons
}

/** Saves the TLY Pay site of Settings > Advanced; the store connects again afterwards. */
export async function saveSiteMode(mode: string): Promise<Result> {
  return (await api.mutate<{ tlyPaySetSiteMode: Result }, { mode: string }>(
    `mutation TlyPaySite($mode: String!) { tlyPaySetSiteMode(mode: $mode) { result retry } }`, { mode })).tlyPaySetSiteMode
}

export async function createPaymentMethod(name: string): Promise<Result> {
  return (await api.mutate<{ tlyPayCreatePaymentMethod: Result }, { name: string }>(
    `mutation TlyPayMethod($name: String!) { tlyPayCreatePaymentMethod(name: $name) { result retry } }`,
    { name })).tlyPayCreatePaymentMethod
}

export async function listOrders(filter: string, skip: number, take: number): Promise<{ items: OrderRow[]; totalItems: number;
  counts: OrderCounts }> {
  return (await api.query<{ tlyPayOrders: { items: OrderRow[]; totalItems: number; counts: OrderCounts } },
    { filter: string; skip: number; take: number }>(
    `query TlyPayOrders($filter: String, $skip: Int, $take: Int) { tlyPayOrders(filter: $filter, skip: $skip, take: $take) {
      items { ${ROW_FIELDS} } totalItems counts { all open paid attention closed creating } } }`,
    { filter, skip, take })).tlyPayOrders
}

export async function readOrder(id: string): Promise<OrderDetail | null> {
  return (await api.query<{ tlyPayOrder: OrderDetail | null }, { id: string }>(
    `query TlyPayOrder($id: String!) { tlyPayOrder(id: $id) { row { ${ROW_FIELDS} } checkoutOrigin returnUrl clientRef
      live { status statusVersion activatedAt paymentExpiresAt updatedAt } liveErr
      events { eventId status statusVersion occurredAt receivedAt outcome processedAt } } }`, { id })).tlyPayOrder
}

export async function orderIntent(orderCode: string): Promise<string | null> {
  return (await api.query<{ tlyPayOrderIntent: string | null }, { orderCode: string }>(
    `query TlyPayOrderIntent($orderCode: String!) { tlyPayOrderIntent(orderCode: $orderCode) }`, { orderCode })).tlyPayOrderIntent
}

export async function reconcile(id: string): Promise<Result> {
  return (await api.mutate<{ tlyPayReconcile: Result }, { id: string }>(
    `mutation TlyPayReconcile($id: String!) { tlyPayReconcile(id: $id) { result retry } }`, { id })).tlyPayReconcile
}
