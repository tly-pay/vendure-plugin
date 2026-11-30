import { createHash } from "node:crypto"
import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { Inject, Injectable, OnModuleInit } from "@nestjs/common"
import {
  ActiveOrderService, ConfigService, EventBus, HistoryService, ID, isGraphQlErrorResult, JobQueue, JobQueueService, Logger,
  Order, OrderService, OrderStateTransitionEvent, PaymentMethod, PaymentMethodService, RequestContext,
  RequestContextService, TransactionalConnection, TranslatorService, VENDURE_VERSION,
} from "@vendure/core"
import { HistoryEntryType, LanguageCode } from "@vendure/common/lib/generated-types"
import { DEFAULT_CHANNEL_CODE } from "@vendure/common/lib/shared-constants"
import { CLIENT_REF_NAMESPACE, ICON_MARK, TlyPayCheckoutIconSettings, TlyPayCheckoutSettings, TlyPayClientRefService,
  TlyPayCoinNamesSettings, TlyPaySiteSettings } from "./client-ref"
import { ConnectFlow, ConnectResult } from "./connect-flow"
import { CALLBACK_PATH, Connection, ConnectionError, ConnectionService, ConnectionStatus } from "./connection"
import { connectionCheckAnswer, pluginVersion, WebhookAnswer } from "./connection-check"
import { isRecord, PAID_STATUSES, PaymentAsset, PaymentView, TlyStatus } from "./contracts"
import { CheckoutRejected, embeddedBody, PaymentAssociation, TlyPayCreationService } from "./creation-service"
import { decideOwnership } from "./ownership"
import { PaymentSync } from "./payment-sync"
import { IntentRow, ORDER_FILTERS, StoredEvent, TypeOrmAssociationStore, TypeOrmEventInbox } from "./persistence"
import { PublicApiClient, TlyApiError } from "./public-api"
import { SealedRecords, TypeOrmRecordStore } from "./records"
import { ReleaseConfig, releaseConfig, siteRelease, widgetScriptUrl } from "./release-config"
import { SecretBox } from "./secret-box"
import { CONNECTION_CHECK, InvalidSignedEvent, PAYMENT_UPDATED, paymentEvent, SignedPaymentEvent, SignedRequest,
  verifyConnectionCheck, verifySignedRequest } from "./signed-webhook"

export const TLY_PAY_PLUGIN_OPTIONS = Symbol("TLY_PAY_PLUGIN_OPTIONS")
/**
 * Code of the TLY Pay payment method handler, as stored on the Channel's payment method.
 * @category Payment
 */
export const HANDLER_CODE = "tly-pay"
/**
 * Code of the eligibility checker that offers the method only while the connection is ready.
 * @category Payment
 */
export const CHECKER_CODE = "tly-pay-ready"
const LOG_CONTEXT = "TlyPay"
const SYNC_QUEUE = "tly-pay-sync"
const COINS_DIR = join(__dirname, "..", "assets", "coins")
const FALLBACK_COIN = "coin.svg"

/**
 * Coins TLY Pay supports, in the order checkout shows their icons. This is the only place that holds
 * the catalog: the Dashboard and the Shop API receive it as checkout icon options. Each mark is labelled
 * with its uppercase form and drawn from `assets/coins/<mark>.svg`; USDT0 shares `usdt` (see `assetMark`).
 */
export const CHECKOUT_ICON_CATALOG: readonly string[] = ["usdt", "usdc", "dai", "eth", "btc", "bnb", "pol", "trx", "ltc"]

/**
 * The checkout icon mark of an asset symbol: its lowercase symbol, except USDT0 (Arbitrum One), which is
 * Tether USD and shares the `usdt` mark, so USDT and USDT0 show one icon.
 */
export function assetMark(symbol: string): string {
  return symbol.toUpperCase() === "USDT0" ? "usdt" : symbol.toLowerCase()
}

/**
 * One checkout icon: a mark with its label and bundled artwork.
 * @category Storefront
 */
export type CheckoutIcon = { mark: string; label: string; iconUrl: string }

/**
 * A checkout icon the merchant can choose, and whether the Store accepts its coin now.
 * @category Storefront
 */
export type CheckoutIconOption = CheckoutIcon & { accepted: boolean }

/** Marks of the Store's assets, deduplicated in Store order; a symbol that is not a mark is skipped. */
function storeMarks(assets: PaymentAsset[]): string[] {
  return [...new Set(assets.map((asset) => assetMark(asset.symbol)).filter((mark) => ICON_MARK.test(mark)))]
}

/**
 * Marks the Store accepts now, in option order: catalog marks first, then the others in Store order.
 * This is the selection while none was saved and the one Sync with TLY Pay store saves.
 */
export function acceptedMarks(assets: PaymentAsset[]): string[] {
  const accepted = storeMarks(assets)
  return [...new Set([...CHECKOUT_ICON_CATALOG, ...accepted])].filter((mark) => accepted.includes(mark))
}

/**
 * Checkout icon options in the order checkout shows them: the catalog, then the other marks the Store
 * accepts in Store order, then other chosen marks, so every chosen mark stays listed and can be removed.
 * Each option is labelled with its uppercase mark (`USDT` for the Tether mark USDT0 shares).
 */
export function checkoutIconOptions(assets: PaymentAsset[], chosen: string[],
  iconUrl: (mark: string) => string): CheckoutIconOption[] {
  const accepted = storeMarks(assets)
  return [...new Set([...CHECKOUT_ICON_CATALOG, ...accepted, ...chosen.filter((mark) => ICON_MARK.test(mark))])]
    .map((mark) => ({ mark, label: mark.toUpperCase(), iconUrl: iconUrl(mark), accepted: accepted.includes(mark) }))
}

/**
 * Customer copy of the Shop API, in English. Each entry is looked up in Vendure's message catalogs as
 * `tlyPay.<name>` first, so a host translates it with `I18nService.addTranslation()`. `listLocale` is
 * the BCP 47 tag whose list format joins the coin names, so a translated sentence gets a list in its
 * own language.
 */
export const CHECKOUT_MESSAGES = {
  title: "Crypto payment",
  coinNames: "Pay with {list}.",
  coinNamesGeneric: "Pay with supported crypto assets through TLY Pay Checkout.",
  listLocale: "en",
} as const

/** A checkout message in the request's language when a catalog has it, else its English text. */
function checkoutMessage(ctx: RequestContext, name: keyof typeof CHECKOUT_MESSAGES, list = ""): string {
  const key = `${CLIENT_REF_NAMESPACE}.${name}`
  const text = ctx.translate(key, { list })
  // Vendure answers the key itself for an entry no catalog has.
  return text === key ? CHECKOUT_MESSAGES[name].replace("{list}", () => list) : text
}

/** Joins coin labels with the list format of a locale: "USDT and USDC", "USDT, USDC, and DAI" in English. */
export function coinList(labels: string[], locale: string): string {
  const join = (tag: string) => new Intl.ListFormat(tag, { style: "long", type: "conjunction" }).format(labels)
  try {
    return join(locale.replace(/_/g, "-"))
  } catch {
    return join(CHECKOUT_MESSAGES.listLocale)
  }
}

/**
 * Site-private values the Vendure host passes to `TlyPayPlugin.init()`.
 * @category Plugin
 */
export type TlyPayPluginOptions = {
  /**
   * Public HTTPS URL under which this Vendure server's REST routes are reachable, for example
   * `https://shop.example.com`; TLY Pay calls `<publicUrl>/tly-pay/webhook` and returns to
   * `<publicUrl>/tly-pay/connect/return`.
   */
  publicUrl: string
  /** Secret of at least 32 characters that encrypts the saved connection at rest. */
  secretKey: string
}

/**
 * Storefront presentation of the payment method for the current Channel and Order.
 * @category Storefront
 */
export type CheckoutPresentation = {
  available: boolean
  checkoutMode: string
  widgetScriptUrl: string
  widgetActionTimeoutSecs: number
  paidStatuses: string[]
  /** The native name of the Channel's TLY Pay payment method, or the default "Crypto payment". */
  title: string
  /** The sentence that names the coins under the title, or null while the merchant does not show it. */
  coinNames: string | null
  /** The marks the merchant chose, in option order, whether or not the Store accepts them. */
  icons: CheckoutIcon[]
}

/**
 * The Payment created for the active Order and what the storefront needs to open or follow it.
 * @category Storefront
 */
export type PaymentSession = {
  paymentId: string
  checkoutMode: string
  hostedUrl: string
  returnUrl: string | null
  widgetScriptUrl: string
  widgetActionTimeoutSecs: number
  paidStatuses: string[]
}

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
  settledAt: Date | null
  createdAt: Date
  updatedAt: Date
}

/**
 * The plugin's runtime: connection, checkout, Webhook intake and Payment synchronization on Vendure's
 * own services. Every request to TLY Pay uses the saved connection and the packaged release constants
 * with the Origins of the site chosen in Settings > Advanced; an incomplete release fails closed.
 * @category Services
 */
@Injectable()
export class TlyPayService implements OnModuleInit {
  /** Packaged constants; the Origins in effect come from `release()`. */
  private readonly packaged: ReleaseConfig | null = releaseConfig()
  /** @internal */
  readonly connections: ConnectionService
  /** @internal */
  readonly flow: ConnectFlow
  /** @internal */
  readonly associations: TypeOrmAssociationStore
  /** @internal */
  readonly inbox: TypeOrmEventInbox
  /** @internal */
  readonly checkoutSettings: TlyPayCheckoutSettings
  /** @internal */
  readonly iconSettings: TlyPayCheckoutIconSettings
  /** @internal */
  readonly coinNameSettings: TlyPayCoinNamesSettings
  /** @internal */
  readonly siteSettings: TlyPaySiteSettings
  private readonly sync: PaymentSync
  private readonly coins: Set<string>
  private queue: JobQueue<{ paymentId: string }> | undefined

  /** @internal */
  constructor(
    @Inject(TLY_PAY_PLUGIN_OPTIONS) private readonly options: TlyPayPluginOptions,
    private readonly connection: TransactionalConnection,
    private readonly clientRefs: TlyPayClientRefService,
    private readonly jobQueues: JobQueueService,
    private readonly requestContexts: RequestContextService,
    private readonly orders: OrderService,
    private readonly activeOrders: ActiveOrderService,
    private readonly paymentMethods: PaymentMethodService,
    private readonly history: HistoryService,
    private readonly config: ConfigService,
    private readonly translator: TranslatorService,
    private readonly events: EventBus,
  ) {
    if (options === undefined) throw new TypeError("Configure the plugin with TlyPayPlugin.init({ publicUrl, secretKey })")
    const records = new SealedRecords(new TypeOrmRecordStore(connection), new SecretBox(options.secretKey))
    const batch = this.packaged?.recoveryBatchSize ?? 1
    this.siteSettings = new TlyPaySiteSettings(connection)
    this.connections = new ConnectionService({ records, release: () => this.release(), publicUrl: options.publicUrl,
      api: (apiKey, release) => new PublicApiClient(release, apiKey) })
    this.flow = new ConnectFlow(records, this.connections)
    this.associations = new TypeOrmAssociationStore(connection, batch)
    this.inbox = new TypeOrmEventInbox(connection, batch)
    this.checkoutSettings = new TlyPayCheckoutSettings(connection)
    this.iconSettings = new TlyPayCheckoutIconSettings(connection)
    this.coinNameSettings = new TlyPayCoinNamesSettings(connection)
    this.sync = new PaymentSync(this.associations, this.inbox, {
      settle: (intent) => this.settleOrder(intent),
      note: (intent, status) => this.noteOrder(intent, status),
    }, () => this.connections.get(), (apiKey) => this.api(apiKey), () => this.clientRefs.get(),
    this.packaged?.paymentRecoveryDelaySecs ?? 0)
    this.coins = new Set(existsSync(COINS_DIR) ? readdirSync(COINS_DIR).filter((name) => /^[a-z0-9_]+\.svg$/.test(name)) : [])
  }

  /** @internal */
  async onModuleInit(): Promise<void> {
    this.queue = await this.jobQueues.createQueue<{ paymentId: string }>({
      name: SYNC_QUEUE,
      process: async (job) => {
        const outcome = await this.sync.sync(job.data.paymentId)
        if (outcome !== "applied" && outcome !== "settled" && outcome !== "already_settled") {
          Logger.warn(`Payment ${job.data.paymentId} was not applied: ${outcome}`, LOG_CONTEXT)
        }
        return { outcome }
      },
    })
    this.events.ofType(OrderStateTransitionEvent).subscribe((event) => {
      if (event.toState !== "Cancelled") return
      this.cancelForOrder(event.ctx.channel.token, event.order.code).catch((error: Error) => {
        Logger.error(`TLY Pay Payment of cancelled Order ${event.order.code} could not be cancelled: ${error.message}`,
          LOG_CONTEXT)
      })
    })
  }

  /**
   * After Vendure cancels an Order: cancels its TLY Pay Payments that are still open, so a cancelled Order
   * cannot be paid. A Payment that received funds or is closed,
   * or that belongs to another TLY Store than the connected one, is left as it is. The change reaches the
   * Orders view through the notification and the queued sync. Answers the resulting status per Payment.
   */
  async cancelForOrder(channelToken: string, orderCode: string): Promise<string[]> {
    const intents = (await this.associations.findOrderIntents(channelToken, orderCode))
      .filter((intent) => intent.paymentId !== null)
    if (intents.length === 0) return []
    const connection = await this.connections.get()
    if (connection === null) return []
    const api = await this.api(connection.apiKey)
    const results: string[] = []
    for (const intent of intents) {
      if (intent.storeId !== connection.storeId) continue
      const view = await api.getPayment(intent.paymentId!)
      if (view.status !== "open") {
        results.push(view.status)
        continue
      }
      let status: string
      try {
        status = (await api.cancelPayment(view.paymentId)).status
      } catch (error) {
        // 409: the Payment left `open` meanwhile (paid, expired); the sync below reads its status.
        if (!(error instanceof TlyApiError) || error.httpStatus !== 409) throw error
        status = "conflict"
      }
      Logger.info(`TLY Pay Payment ${view.paymentId} of cancelled Order ${orderCode}: ${status}`, LOG_CONTEXT)
      results.push(status)
      await this.enqueue(view.paymentId)
    }
    return results
  }

  /**
   * The release constants with the Origins of the stored site, or null for an incomplete release.
   * @internal
   */
  async release(): Promise<ReleaseConfig | null> {
    return this.packaged === null ? null : siteRelease(this.packaged, await this.siteSettings.get())
  }

  /** @internal */
  async api(apiKey: string): Promise<PublicApiClient> {
    return this.connections.api(apiKey)
  }

  /**
   * Base of the plugin's public routes under the host's public URL.
   * @internal
   */
  publicBase(): string {
    return this.options.publicUrl.replace(/\/+$/, "")
  }

  /** @internal */
  callbackUrl(): string {
    return this.publicBase() + CALLBACK_PATH
  }

  /**
   * The bundled icon file of a mark, or the neutral fallback.
   * @internal
   */
  coinFile(mark: string): string {
    const name = `${mark}.svg`
    return this.coins.has(name) ? name : FALLBACK_COIN
  }

  /**
   * Checkout icon options for the Store's assets and the chosen marks, with the plugin's public icon URLs.
   * @internal
   */
  iconOptions(assets: PaymentAsset[], chosen: string[]): CheckoutIconOption[] {
    return checkoutIconOptions(assets, chosen, (mark) => `${this.publicBase()}/tly-pay/coins/${this.coinFile(mark)}`)
  }

  /**
   * The marks the merchant chose, which may be none, or every mark the Store accepts while none was saved.
   * @internal
   */
  async chosenMarks(assets: PaymentAsset[]): Promise<string[]> {
    return await this.iconSettings.get() ?? acceptedMarks(assets)
  }

  /**
   * Re-reads the Store through the connection check, then saves the coins it accepts now as the checkout
   * icons. A failed check reports its code and keeps the previous choice; the coin names switch and the
   * title are not changed.
   * @internal
   */
  async syncCheckoutIcons(): Promise<ConnectResult> {
    await this.connections.refresh()
    const status = await this.connections.status()
    // Without a saved connection the check cannot run.
    const code = status.connected ? status.lastErr : "api_key_required"
    if (code !== "") return { result: code, retry: false }
    await this.iconSettings.set(acceptedMarks(status.paymentAssets))
    return { result: "checkout_icons_synced", retry: false }
  }

  /** @internal */
  coinPath(file: string): string | null {
    return this.coins.has(file) ? join(COINS_DIR, file) : null
  }

  // Connection

  /** The saved connection as the Dashboard shows it, without Secrets. */
  async status(): Promise<ConnectionStatus> {
    return this.connections.status()
  }

  /** @internal */
  async start(ctx: RequestContext, adminUrl: string, popup: boolean): Promise<{ url: string | null; result: string }> {
    try {
      const url = await this.flow.start({ userId: String(ctx.activeUserId ?? ""), adminUrl, popup,
        currency: ctx.channel.defaultCurrencyCode })
      return { url, result: "started" }
    } catch (error) {
      if (error instanceof ConnectionError) return { url: null, result: error.code }
      throw error
    }
  }

  /** @internal */
  complete(ctx: RequestContext, state: string, code: string | null): Promise<ConnectResult> {
    return this.flow.complete(state, code, String(ctx.activeUserId ?? ""))
  }

  /** @internal */
  async disconnect(confirm: boolean): Promise<ConnectResult> {
    if (!confirm) return { result: "disconnect_unconfirmed", retry: false }
    await this.connections.disconnect()
    return { result: "disconnected", retry: false }
  }

  /** Rechecks the connection, the Store's readiness and the Webhook Secrets, as the hourly task does. */
  async refreshConnection(): Promise<void> {
    await this.connections.refresh()
  }

  // Checkout

  /**
   * Whether the payment method may be offered for this Order: see `ConnectionService.available`.
   * @internal
   */
  async eligible(order: Order): Promise<boolean> {
    return await this.connections.available(order.currencyCode) !== null
  }

  /** How the storefront presents the payment method for the active Order of `ctx` (the Shop API `tlyPayCheckout`). */
  async presentation(ctx: RequestContext): Promise<CheckoutPresentation> {
    const order = ctx.session === undefined ? undefined : await this.activeOrders.getActiveOrder(ctx, undefined)
    const release = await this.release()
    const connection = release === null ? null
      : await this.connections.available(order?.currencyCode ?? ctx.currencyCode)
    const assets = connection?.paymentAssets ?? []
    const chosen = connection === null ? [] : await this.chosenMarks(assets)
    const icons = this.iconOptions(assets, chosen).filter((option) => chosen.includes(option.mark))
      .map(({ mark, label, iconUrl }) => ({ mark, label, iconUrl }))
    return {
      available: connection !== null,
      checkoutMode: await this.checkoutSettings.get(),
      widgetScriptUrl: release === null ? "" : widgetScriptUrl(release),
      widgetActionTimeoutSecs: release?.widgetActionTimeoutSecs ?? 0,
      paidStatuses: [...PAID_STATUSES],
      title: (await this.checkoutTitle(ctx)).title,
      coinNames: connection !== null && await this.coinNameSettings.get() ? coinNamesText(ctx, icons, assets) : null,
      icons,
    }
  }

  /**
   * The checkout title and the payment method it belongs to. Vendure's native, translatable name of the
   * Channel's TLY Pay payment method is the title source: it is what `eligiblePaymentMethods` and the
   * Dashboard show, and the merchant edits it under Settings > Payment methods. The method is the one a
   * Payment is created with (the enabled one, else the first); without a method or a name the title is
   * the default.
   * @internal
   */
  async checkoutTitle(ctx: RequestContext): Promise<{ title: string; methodId: ID | null }> {
    const methods = await this.channelMethods(ctx)
    const method = methods.find((candidate) => candidate.enabled) ?? methods[0]
    let name = ""
    if (method !== undefined) {
      try {
        name = (this.translator.translate(method, ctx).name ?? "").trim()
      } catch {
        // A method without a translation has no name to show.
      }
    }
    return { title: name === "" ? checkoutMessage(ctx, "title") : name, methodId: method?.id ?? null }
  }

  /**
   * Creates or recovers the Payment of the active Order in `ArrangingPayment`, using the Channel's
   * enabled TLY Pay payment method. The Order's existing Payment of the connected Store, for the same
   * currency and amount, is continued even after the Store changed its pricing currency; a new Payment
   * needs the connection to be available for the Order's currency.
   */
  async createPayment(ctx: RequestContext, returnUrl: string | null): Promise<PaymentSession> {
    const release = await this.release()
    if (release === null) throw new CheckoutRejected("connection_unavailable")
    const order = ctx.session === undefined ? undefined : await this.activeOrders.getActiveOrder(ctx, undefined)
    if (order === undefined) throw new CheckoutRejected("no_active_order")
    if (order.state !== "ArrangingPayment") throw new CheckoutRejected("order_state_invalid")
    const method = (await this.channelMethods(ctx)).find((candidate) => candidate.enabled)
    const connection = await this.connections.get()
    if (method === undefined || connection === null) throw new CheckoutRejected("checkout_unavailable")
    const creation = await this.creation(connection, release)
    let created: PaymentAssociation & { view: PaymentView }
    try {
      created = await creation.createOrRecover({
        channelToken: ctx.channel.token, orderCode: order.code, paymentMethodCode: method.code,
        amountMinor: order.totalWithTax, currencyCode: order.currencyCode,
        checkoutMode: await this.checkoutSettings.get(), returnUrl,
      }, async () => await this.connections.available(order.currencyCode) !== null)
    } catch (error) {
      if (error instanceof CheckoutRejected) throw error
      Logger.warn(`Payment creation for Order ${order.code} did not complete: ${(error as Error).message}`, LOG_CONTEXT)
      throw new CheckoutRejected("payment_pending")
    }
    const embedded = embeddedBody(created.requestBody)
    const body = JSON.parse(created.requestBody) as Record<string, unknown>
    return {
      paymentId: created.view.paymentId,
      checkoutMode: embedded ? "embedded" : "hosted",
      hostedUrl: created.hostedUrl as string,
      returnUrl: embedded && typeof body.return_url === "string" ? body.return_url : null,
      widgetScriptUrl: widgetScriptUrl(release),
      widgetActionTimeoutSecs: release.widgetActionTimeoutSecs,
      paidStatuses: [...PAID_STATUSES],
    }
  }

  /**
   * Whether an admin context may add a verified paid Payment of this Order, Channel and total. Vendure
   * runs the eligibility checker again when the plugin settles, so a Payment created before the Store
   * changed its pricing currency or readiness still settles; customers are offered the method only
   * while the connection is available.
   * @internal
   */
  async settlable(ctx: RequestContext, order: Order): Promise<boolean> {
    if (ctx.apiType !== "admin") return false
    const intents = await this.associations.findOrderIntents(ctx.channel.token, order.code)
    return intents.some((intent) => intent.status !== null
      && (PAID_STATUSES as readonly string[]).includes(intent.status) && matchesPayment(order, intent.requestBody))
  }

  /**
   * Validates the settlement the plugin itself requested for a verified paid Payment of this Order,
   * Channel and amount; every other call is declined.
   * @internal
   */
  async verifySettlement(ctx: RequestContext, order: Order, amount: number, paymentId: unknown): Promise<string | null> {
    if (typeof paymentId !== "string") return null
    const intent = await this.associations.findByPaymentId(paymentId)
    if (intent === null || intent.orderCode !== order.code || intent.channelToken !== ctx.channel.token
      || intent.status === null || !(PAID_STATUSES as readonly string[]).includes(intent.status)
      || sourceRaw(intent.requestBody) !== String(amount)) {
      return null
    }
    return intent.paymentId
  }

  // Webhook

  /**
   * Handles one Webhook delivery and returns the answer to write: 401 for missing or malformed
   * headers, a rejected signature or timestamp; 503 while not connected or while storage or creation
   * recovery fails transiently; 400 for a verified body that is not a valid Event, a connection check
   * naming another Endpoint, or invalid Payment fields of a known Payment; 200 with the site's facts
   * and a signed acknowledgment for TLY Pay's connection check; and 204 once a local Event is stored,
   * a foreign one is ignored or the signed event type is one this version does not know.
   * @internal
   */
  async webhook(body: Uint8Array, headers: Record<string, string | undefined>): Promise<WebhookAnswer> {
    const release = this.packaged
    const connection = release === null ? null : await this.connections.get()
    if (release === null || connection === null) return { status: 503 }
    let request: SignedRequest
    try {
      request = verifySignedRequest(body, headers,
        [connection.webhookSecret, connection.pendingWebhookSecret].filter((secret) => secret !== ""),
        Math.floor(Date.now() / 1000), release.webhookToleranceSecs)
    } catch (error) {
      return { status: error instanceof InvalidSignedEvent ? 400 : 401 }
    }
    if (request.eventType === CONNECTION_CHECK) {
      try {
        verifyConnectionCheck(request, connection.endpointId)
      } catch {
        return { status: 400 }
      }
      // A check is not an event: nothing is stored or queued.
      return connectionCheckAnswer(request, { pluginVersion: pluginVersion(), platformVersion: VENDURE_VERSION,
        gatewayEnabled: await this.gatewayEnabled() })
    }
    // A signed event type this version does not know is acknowledged and ignored.
    if (request.eventType !== null && request.eventType !== PAYMENT_UPDATED) return { status: 204 }
    let event: SignedPaymentEvent
    try {
      event = paymentEvent(request)
    } catch {
      return { status: 400 }
    }
    return { status: await this.receivePayment(event, connection, body) }
  }

  /**
   * The native payment method switch for the connection check: at least one PaymentMethod using the
   * TLY Pay handler is enabled, in any Channel. The connection's readiness takes no part.
   * @internal
   */
  async gatewayEnabled(): Promise<boolean> {
    const methods = await this.connection.getRepository(undefined, PaymentMethod).find({ where: { enabled: true } })
    return methods.some((method) => method.handler?.code === HANDLER_CODE)
  }

  private async receivePayment(event: SignedPaymentEvent, connection: Connection, body: Uint8Array): Promise<number> {
    const decision = await decideOwnership(event, await this.clientRefs.get(), this.associations,
      await this.creation(connection))
    if (decision.action === "ignore") {
      if (decision.reason === "no_intent") {
        Logger.warn(`Event ${event.eventId} of Payment ${event.paymentId} has no local intent`, LOG_CONTEXT)
      }
      return 204
    }
    if (decision.action !== "process") {
      if (decision.action === "reject") Logger.error(`Event ${event.eventId} has invalid Payment fields`, LOG_CONTEXT)
      return decision.httpStatus
    }
    try {
      const stored = await this.inbox.store({
        eventId: event.eventId, paymentId: event.paymentId, status: decision.payment.status,
        statusVersion: event.statusVersion, occurredAt: decision.payment.occurredAt,
        bodyHash: createHash("sha256").update(body).digest("hex"), receivedAt: new Date(),
      })
      if (stored === "conflict") {
        Logger.error(`Event ${event.eventId} was received again with other content; the stored Event is kept`, LOG_CONTEXT)
        return 204
      }
      await this.enqueue(event.paymentId)
    } catch (error) {
      Logger.warn(`Event ${event.eventId} could not be stored: ${(error as Error).message}`, LOG_CONTEXT)
      return 503
    }
    return 204
  }

  private async enqueue(paymentId: string): Promise<void> {
    if (this.queue === undefined) throw new Error("TLY Pay job queue is not ready")
    await this.queue.add({ paymentId })
  }

  // Scheduled work

  /** One run of the recovery task: an early connection check, creation recovery and stored Events. */
  async recover(now: Date = new Date()): Promise<void> {
    if (this.packaged === null) return
    if (await this.connections.earlyCheckDue()) await this.connections.refresh()
    const connection = await this.connections.get()
    if (connection === null) return
    try {
      await (await this.creation(connection)).recoverDue(now)
    } catch (error) {
      Logger.warn(`Payment creation recovery did not complete: ${(error as Error).message}`, LOG_CONTEXT)
    }
    const due = await this.inbox.duePayments(new Date(now.getTime() - this.packaged.paymentRecoveryDelaySecs * 1000), now)
    for (const paymentId of due) await this.enqueue(paymentId)
  }

  // Orders view

  /** @internal */
  async listOrders(ctx: RequestContext, filter: string, skip: number, take: number) {
    const limit = this.config.apiOptions.adminListQueryLimit
    const page = await this.associations.list(ORDER_FILTERS[filter] === undefined ? "all" : filter,
      Math.max(0, skip), Math.min(Math.max(1, take), limit), await this.channelScope(ctx))
    const orders = await this.ordersByCode(ctx, page.items.map((row) => row.orderCode))
    return { items: page.items.map((row) => this.row(row, orders.get(row.orderCode))), totalItems: page.totalItems,
      counts: page.counts }
  }

  /**
   * Local facts, live status and stored Events of one intent; the live read happens once per call.
   * @internal
   */
  async orderDetail(ctx: RequestContext, id: string) {
    const row = await this.associations.findById(id)
    const scope = await this.channelScope(ctx)
    if (row === null || scope !== null && row.channelToken !== scope) return null
    const order = (await this.ordersByCode(ctx, [row.orderCode])).get(row.orderCode)
    const body = JSON.parse(row.requestBody) as Record<string, unknown>
    let live: PaymentView | null = null
    let liveErr: string | null = null
    if (row.paymentId !== null) {
      const connection = await this.connections.get()
      if (connection === null || connection.storeId !== row.storeId) {
        liveErr = "connection_unavailable"
      } else {
        try { live = await (await this.api(connection.apiKey)).getPayment(row.paymentId) } catch (error) {
          liveErr = error instanceof TlyApiError ? error.code : "invalid_response"
        }
      }
    }
    const events: StoredEvent[] = row.paymentId === null ? [] : await this.inbox.forPayment(row.paymentId)
    return {
      row: this.row(row, order),
      checkoutOrigin: typeof body.checkout_origin === "string" ? body.checkout_origin : null,
      returnUrl: typeof body.return_url === "string" ? body.return_url : null,
      clientRef: typeof body.client_ref === "string" ? body.client_ref : null,
      live, liveErr, events,
    }
  }

  /**
   * The latest intent of a Vendure Order, for the Order detail block.
   * @internal
   */
  async intentForOrder(ctx: RequestContext, orderCode: string): Promise<string | null> {
    const intents = await this.associations.findOrderIntents(ctx.channel.token, orderCode)
    return intents[0]?.id ?? null
  }

  /** @internal */
  async reconcile(ctx: RequestContext, id: string): Promise<ConnectResult> {
    const row = await this.associations.findById(id)
    const scope = await this.channelScope(ctx)
    if (row === null || row.paymentId === null || scope !== null && row.channelToken !== scope) {
      return { result: "reconcile_unavailable", retry: false }
    }
    try {
      await this.enqueue(row.paymentId)
    } catch {
      return { result: "reconcile_failed", retry: false }
    }
    return { result: "reconcile_scheduled", retry: false }
  }

  // Payment method of the current Channel

  /**
   * `missing`, `disabled`, `no_checker` or `ready`.
   * @internal
   */
  async methodState(ctx: RequestContext): Promise<string> {
    const methods = await this.channelMethods(ctx)
    if (methods.length === 0) return "missing"
    if (!methods.some((method) => method.enabled)) return "disabled"
    return methods.some((method) => method.enabled && method.checker?.code === CHECKER_CODE) ? "ready" : "no_checker"
  }

  /** @internal */
  async createMethod(ctx: RequestContext, name: string): Promise<ConnectResult> {
    if (await this.methodState(ctx) !== "missing") return { result: "payment_method_exists", retry: false }
    const title = name.trim()
    if (title === "" || title.length > 255) return { result: "payment_method_invalid", retry: false }
    await this.paymentMethods.create(ctx, {
      code: ctx.channel.code === DEFAULT_CHANNEL_CODE ? HANDLER_CODE
        : `${HANDLER_CODE}-${ctx.channel.code}`.toLowerCase().replace(/[^a-z0-9-]/g, "-"), enabled: true,
      handler: { code: HANDLER_CODE, arguments: [] },
      checker: { code: CHECKER_CODE, arguments: [] },
      translations: [{ languageCode: ctx.languageCode ?? LanguageCode.en, name: title, description: "" }],
    })
    return { result: "payment_method_created", retry: false }
  }

  // Internals

  private async creation(connection: Connection, effective?: ReleaseConfig | null): Promise<TlyPayCreationService> {
    const release = effective === undefined ? await this.release() : effective
    if (release === null) throw new ConnectionError("connection_unavailable")
    return new TlyPayCreationService(new PublicApiClient(release, connection.apiKey), this.associations, release,
      await this.clientRefs.get(),
      async () => {
        const current = await this.connections.get()
        if (current === null) throw new ConnectionError("api_key_required")
        return current
      })
  }

  private async channelMethods(ctx: RequestContext): Promise<PaymentMethod[]> {
    const methods = await this.connection.getRepository(ctx, PaymentMethod).createQueryBuilder("method")
      .leftJoinAndSelect("method.translations", "translation")
      .leftJoin("method.channels", "channel").where("channel.id = :channelId", { channelId: ctx.channelId }).getMany()
    return methods.filter((method) => method.handler?.code === HANDLER_CODE)
  }

  /** Administrators of the default Channel see every Channel; others only their own. */
  private async channelScope(ctx: RequestContext): Promise<string | null> {
    return ctx.channel.code === DEFAULT_CHANNEL_CODE ? null : ctx.channel.token
  }

  private async ordersByCode(ctx: RequestContext, codes: string[]): Promise<Map<string, { id: ID; state: string }>> {
    if (codes.length === 0) return new Map()
    const rows = await this.connection.getRepository(ctx, Order).createQueryBuilder("order")
      .select(["order.id", "order.code", "order.state"]).where("order.code IN (:...codes)", { codes }).getMany()
    return new Map(rows.map((order) => [order.code, { id: order.id, state: order.state }]))
  }

  private row(row: IntentRow, order: { id: ID; state: string } | undefined): OrderRow {
    let source: Record<string, unknown> = {}
    try {
      const body: unknown = JSON.parse(row.requestBody)
      if (isRecord(body) && isRecord(body.source_amount)) source = body.source_amount
    } catch { source = {} }
    return {
      id: row.id, orderCode: row.orderCode, orderId: order === undefined ? null : String(order.id),
      orderState: order?.state ?? null, state: row.state, status: row.status, statusVersion: row.statusVersion,
      amountRaw: typeof source.amount_raw === "string" ? source.amount_raw : "",
      currency: typeof source.currency === "string" ? source.currency : "",
      checkoutMode: embeddedBody(row.requestBody) ? "embedded" : "hosted", paymentId: row.paymentId,
      err: row.err, settleErr: row.settleErr, settledAt: row.settledAt, createdAt: row.createdAt, updatedAt: row.updatedAt,
    }
  }

  /**
   * Adds the Settled Vendure Payment for a verified paid Payment, once. An Order back in `AddingItems`
   * is moved to `ArrangingPayment` first. Vendure recalculates the Order on that transition and writes
   * the new totals before it may refuse it (for example when the selected shipping method is no longer
   * eligible). A refused transition (`order_transition_refused`) or a recalculated total that no
   * longer equals the Payment (`amount_mismatch`) rolls the transaction back: no Vendure Payment is
   * added and the Order keeps its state and totals.
   */
  private async settleOrder(intent: PaymentAssociation): Promise<string> {
    const paymentId = intent.paymentId
    if (paymentId === null) return "payment_association_missing"
    const ctx = await this.requestContexts.create({ apiType: "admin", channelOrToken: intent.channelToken })
    try {
      return await this.connection.withTransaction(ctx, async (tx) => {
        const order = await this.orders.findOneByCode(tx, intent.orderCode, ["payments"])
        if (order === undefined) return "order_missing"
        if (order.payments?.some((payment) => payment.transactionId === paymentId && payment.state === "Settled")) {
          return "already_settled"
        }
        if (!matchesPayment(order, intent.requestBody)) return "amount_mismatch"
        if (order.state === "AddingItems") {
          const moved = await this.orders.transitionToState(tx, order.id, "ArrangingPayment")
          if (isGraphQlErrorResult(moved)) {
            Logger.warn(`Order ${order.code} was not moved to ArrangingPayment for Payment ${paymentId}: `
              + moved.transitionError, LOG_CONTEXT)
            throw new SettlementAborted("order_transition_refused")
          }
          if (!matchesPayment(moved, intent.requestBody)) throw new SettlementAborted("amount_mismatch")
        } else if (order.state !== "ArrangingPayment") {
          return `order_state_${order.state.toLowerCase()}`.slice(0, 64)
        }
        const result = await this.orders.addPaymentToOrder(tx, order.id,
          { method: intent.paymentMethodCode, metadata: { paymentId } })
        return isGraphQlErrorResult(result) ? "payment_declined" : "settled"
      })
    } catch (error) {
      if (error instanceof SettlementAborted) return error.code
      throw error
    }
  }

  private async noteOrder(intent: PaymentAssociation, status: TlyStatus): Promise<void> {
    const notes: Partial<Record<TlyStatus, string>> = {
      partially_paid: "TLY Pay received a partial payment. Keep the order out of fulfillment and review it in TLY Pay.",
      overpaid: "TLY Pay reports an overpayment. Review the Payment in TLY Pay.",
      review_required: "TLY Pay requires review before fulfillment.",
      expired: "TLY Pay reports that the unpaid Payment is no longer payable.",
      cancelled: "TLY Pay reports that the unpaid Payment was cancelled.",
    }
    const note = notes[status]
    if (note === undefined) return
    const ctx = await this.requestContexts.create({ apiType: "admin", channelOrToken: intent.channelToken })
    const order = await this.orders.findOneByCode(ctx, intent.orderCode)
    if (order === undefined) return
    await this.history.createHistoryEntryForOrder({ ctx, orderId: order.id, type: HistoryEntryType.ORDER_NOTE,
      data: { note: `${note} (${intent.paymentId})` } }, false)
  }
}

/**
 * The sentence that names the coins under the title. It always agrees with the icons: the labels of the
 * icons shown, or of the coins the Store accepts while no icon is chosen, and the generic sentence while
 * the Store accepts none either.
 */
function coinNamesText(ctx: RequestContext, icons: CheckoutIcon[], assets: PaymentAsset[]): string {
  const labels = icons.length > 0 ? icons.map((icon) => icon.label)
    : acceptedMarks(assets).map((mark) => mark.toUpperCase())
  if (labels.length === 0) return checkoutMessage(ctx, "coinNamesGeneric")
  return checkoutMessage(ctx, "coinNames", coinList(labels, checkoutMessage(ctx, "listLocale")))
}

function sourceField(requestBody: string, field: string): string | null {
  try {
    const body: unknown = JSON.parse(requestBody)
    const source = isRecord(body) ? body.source_amount : null
    return isRecord(source) && typeof source[field] === "string" ? source[field] as string : null
  } catch { return null }
}

function sourceRaw(requestBody: string): string | null {
  return sourceField(requestBody, "amount_raw")
}

function sourceCurrency(requestBody: string): string | null {
  return sourceField(requestBody, "currency")
}

/** Whether the Order's total and currency are exactly the source amount of the Payment's request. */
function matchesPayment(order: Pick<Order, "totalWithTax" | "currencyCode">, requestBody: string): boolean {
  return String(order.totalWithTax) === sourceRaw(requestBody) && order.currencyCode === sourceCurrency(requestBody)
}

/** Ends a settlement with a code and rolls back what its transaction wrote. */
class SettlementAborted extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}
