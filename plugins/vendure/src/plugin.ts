import { Permission, PluginCommonModule, ScheduledTask, TransactionalConnection, Type, VendurePlugin } from "@vendure/core"
import { adminApiExtensions, rawWebhookBody, shopApiExtensions, TlyPayAdminResolver, TlyPayController,
  TlyPayShopResolver } from "./api"
import { CHECKOUT_COIN_NAMES_FIELD, CHECKOUT_ICONS_FIELD, CHECKOUT_MODE_FIELD, CLIENT_REF_FIELD, CLIENT_REF_NAMESPACE,
  SITE_MODE_FIELD, TlyPayClientRefService } from "./client-ref"
import { WEBHOOK_PATH } from "./connection"
import { tlyPayEligibilityChecker, tlyPayPaymentHandler } from "./handler"
import { TlyPayEvent, TlyPayPaymentIntent } from "./persistence"
import { TlyPayRecord } from "./records"
import { MIN_SECRET_KEY_LENGTH } from "./secret-box"
import { TLY_PAY_PLUGIN_OPTIONS, TlyPayPluginOptions, TlyPayService } from "./service"

/**
 * Hourly recheck of the saved connection, the Store's readiness and the Webhook Secrets.
 * @category Scheduled tasks
 */
export const connectionCheckTask = new ScheduledTask({
  id: "tly-pay-connection-check",
  description: "Rechecks the TLY Pay connection, Store readiness and Webhook Secrets",
  schedule: (cron) => cron.everyHour(),
  preventOverlap: true,
  execute: async ({ injector }) => injector.get(TlyPayService).refreshConnection(),
})

/**
 * Runs the early connection check after a transient failure, replays due Payment creation intents and
 * dispatches stored Events that are still unprocessed.
 * @category Scheduled tasks
 */
export const recoveryTask = new ScheduledTask({
  id: "tly-pay-recovery",
  description: "Recovers TLY Pay Payment creation and Webhook processing",
  schedule: (cron) => cron.everyMinute(),
  preventOverlap: true,
  execute: async ({ injector }) => injector.get(TlyPayService).recover(),
})

/**
 * TLY Pay crypto payments for Vendure 3.8.
 *
 * Registers the "TLY Pay" payment method handler and its readiness eligibility checker, the Shop API
 * `tlyPayCheckout` query and `createTlyPayPayment` mutation, the Admin API used by the Dashboard
 * extension, the REST routes `/tly-pay/webhook` and `/tly-pay/connect/return`, the encrypted connection
 * storage, the Payment and Event tables, the sync job queue and the scheduled connection check and
 * recovery tasks.
 * @category Plugin
 */
@VendurePlugin({
  imports: [PluginCommonModule],
  providers: [
    { provide: TLY_PAY_PLUGIN_OPTIONS, useFactory: () => TlyPayPlugin.options },
    {
      provide: TlyPayClientRefService,
      useFactory: (connection: TransactionalConnection) => new TlyPayClientRefService(connection),
      inject: [TransactionalConnection],
    },
    TlyPayService,
  ],
  exports: [TlyPayClientRefService, TlyPayService],
  controllers: [TlyPayController],
  entities: [TlyPayRecord, TlyPayPaymentIntent, TlyPayEvent],
  shopApiExtensions: { schema: shopApiExtensions, resolvers: [TlyPayShopResolver] },
  adminApiExtensions: { schema: adminApiExtensions, resolvers: [TlyPayAdminResolver] },
  dashboard: "../dashboard/index.tsx",
  configuration: (config) => {
    const fields = config.settingsStoreFields?.[CLIENT_REF_NAMESPACE] ?? []
    config.settingsStoreFields = {
      ...config.settingsStoreFields,
      [CLIENT_REF_NAMESPACE]: [
        ...fields.filter((field) => ![CLIENT_REF_FIELD, CHECKOUT_MODE_FIELD, CHECKOUT_ICONS_FIELD,
          CHECKOUT_COIN_NAMES_FIELD, SITE_MODE_FIELD].includes(field.name)),
        { name: CLIENT_REF_FIELD, readonly: true, requiresPermission: Permission.SuperAdmin },
        { name: CHECKOUT_MODE_FIELD, readonly: true, requiresPermission: Permission.ReadSettings },
        { name: CHECKOUT_ICONS_FIELD, readonly: true, requiresPermission: Permission.ReadSettings },
        { name: CHECKOUT_COIN_NAMES_FIELD, readonly: true, requiresPermission: Permission.ReadSettings },
        { name: SITE_MODE_FIELD, readonly: true, requiresPermission: Permission.ReadSettings },
      ],
    }
    const payment = config.paymentOptions
    payment.paymentMethodHandlers = [...payment.paymentMethodHandlers.filter((h) => h.code !== tlyPayPaymentHandler.code),
      tlyPayPaymentHandler]
    payment.paymentMethodEligibilityCheckers = [...(payment.paymentMethodEligibilityCheckers ?? [])
      .filter((c) => c.code !== tlyPayEligibilityChecker.code), tlyPayEligibilityChecker]
    config.apiOptions.middleware = [...(config.apiOptions.middleware ?? []),
      { route: WEBHOOK_PATH, handler: rawWebhookBody, beforeListen: true }]
    config.schedulerOptions.tasks = [...(config.schedulerOptions.tasks ?? []).filter((task) =>
      task.id !== connectionCheckTask.id && task.id !== recoveryTask.id), connectionCheckTask, recoveryTask]
    return config
  },
  compatibility: ">=3.8.0 <3.9.0",
})
export class TlyPayPlugin {
  /** @internal */
  static options: TlyPayPluginOptions

  /**
   * Configures the plugin with the host's site-private values. `publicUrl` is the public HTTPS URL of
   * this Vendure server's REST routes; `secretKey` encrypts the saved connection at rest.
   *
   * @example
   * ```ts
   * import { TlyPayPlugin } from '@tly-pay/vendure-plugin'
   *
   * export const config: VendureConfig = {
   *   plugins: [
   *     TlyPayPlugin.init({
   *       publicUrl: process.env.TLY_PAY_PUBLIC_URL!,
   *       secretKey: process.env.TLY_PAY_SECRET_KEY!,
   *     }),
   *   ],
   * }
   * ```
   */
  static init(options: TlyPayPluginOptions): Type<TlyPayPlugin> {
    if (options === null || typeof options !== "object" || typeof options.publicUrl !== "string"
      || !URL.canParse(options.publicUrl)) {
      throw new TypeError("TlyPayPlugin.init() requires publicUrl, the public URL of this Vendure server")
    }
    if (typeof options.secretKey !== "string" || options.secretKey.length < MIN_SECRET_KEY_LENGTH) {
      throw new TypeError(`TlyPayPlugin.init() requires a secretKey of at least ${MIN_SECRET_KEY_LENGTH} characters`)
    }
    this.options = { publicUrl: options.publicUrl, secretKey: options.secretKey }
    return TlyPayPlugin
  }
}
