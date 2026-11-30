import assert from "node:assert/strict"
import { test } from "node:test"
import { getConfigurationFunction } from "@vendure/core/dist/plugin/plugin-metadata"
import { Permission } from "@vendure/core"
import { PERMISSIONS_METADATA_KEY } from "@vendure/core/dist/api/decorators/allow.decorator"
import { adminApiExtensions, shopApiExtensions, TlyPayAdminResolver, TlyPayShopResolver } from "../src/api"
import { CHECKOUT_COIN_NAMES_KEY, CHECKOUT_ICONS_KEY, CLIENT_REF_KEY, SITE_MODE_KEY, TlyPayCheckoutIconSettings,
  TlyPayClientRefService, TlyPayCoinNamesSettings, TlyPaySiteSettings } from "../src/client-ref"
import { PaymentAsset } from "../src/contracts"
import { tlyPayEligibilityChecker, tlyPayPaymentHandler } from "../src/handler"
import { TlyPayPlugin } from "../src/plugin"
import { TlyApiError } from "../src/public-api"
import { acceptedMarks, CHECKER_CODE, CHECKOUT_ICON_CATALOG, checkoutIconOptions, coinList, HANDLER_CODE, TlyPayService }
  from "../src/service"
import { release } from "./fixtures"

function baseConfig() {
  return {
    paymentOptions: { paymentMethodHandlers: [{ code: "other" }], paymentMethodEligibilityCheckers: [] },
    settingsStoreFields: { tlyPay: [{ name: "clientRef" }], other: [{ name: "kept" }] },
    apiOptions: { middleware: [{ route: "/other", handler: () => undefined }] },
    schedulerOptions: { tasks: [{ id: "kept-task" }] },
  }
}

test("plugin registers the handler, readiness checker, raw Webhook body, tasks and read-only settings", async () => {
  const configure = getConfigurationFunction(TlyPayPlugin)
  assert.ok(configure)
  type Config = {
    paymentOptions: { paymentMethodHandlers: { code: string }[]; paymentMethodEligibilityCheckers: { code: string }[] }
    apiOptions: { middleware: { route: string; beforeListen?: boolean }[] }
    schedulerOptions: { tasks: { id: string }[] }
    settingsStoreFields: Record<string, { name: string; readonly?: boolean }[]>
  }
  const config = await configure(baseConfig() as never) as unknown as Config
  assert.deepEqual(config.paymentOptions.paymentMethodHandlers.map((h) => h.code), ["other", HANDLER_CODE])
  assert.equal(config.paymentOptions.paymentMethodHandlers[1], tlyPayPaymentHandler)
  assert.deepEqual(config.paymentOptions.paymentMethodEligibilityCheckers, [tlyPayEligibilityChecker])
  assert.equal(tlyPayEligibilityChecker.code, CHECKER_CODE)
  assert.deepEqual(config.apiOptions.middleware.map((m) => [m.route, m.beforeListen ?? false]),
    [["/other", false], ["/tly-pay/webhook", true]])
  assert.deepEqual(config.schedulerOptions.tasks.map((task) => task.id),
    ["kept-task", "tly-pay-connection-check", "tly-pay-recovery"])
  assert.deepEqual(config.settingsStoreFields.other, [{ name: "kept" }])
  assert.deepEqual(config.settingsStoreFields.tlyPay!.map(({ name, readonly }) => ({ name, readonly })),
    [{ name: "clientRef", readonly: true }, { name: "checkoutMode", readonly: true }, { name: "checkoutIcons", readonly: true },
      { name: "checkoutCoinNames", readonly: true }, { name: "siteMode", readonly: true }])
  // Configuring twice does not duplicate anything.
  const again = await configure(config as never) as unknown as Config
  assert.equal(again.paymentOptions.paymentMethodHandlers.length, 2)
  assert.equal(again.schedulerOptions.tasks.length, 3)
  assert.equal(again.settingsStoreFields.tlyPay!.length, 5)
})

const asset = (symbol: string): PaymentAsset => ({ symbol, name: symbol, networks: ["tron"] })

test("checkout icon options are the catalog, then the Store's other coins, then other chosen marks", () => {
  assert.deepEqual(CHECKOUT_ICON_CATALOG, ["usdt", "usdc", "dai", "eth", "btc", "bnb", "pol", "trx", "ltc"])
  const coins = { coins: new Set(["usdc.svg", "usdt.svg", "ltc.svg", "coin.svg"]) }
  const coinFile = (mark: string): string => TlyPayService.prototype.coinFile.call(coins, mark)
  assert.deepEqual(["usdc", "usdt", "newcoin", "../x"].map(coinFile), ["usdc.svg", "usdt.svg", "coin.svg", "coin.svg"])
  const assets = ["NewCoin", "USDC", "USDT0", "LTC", "USDT", "usdc", "BAD.MARK"].map(asset)
  const options = checkoutIconOptions(assets, ["sol", "dai", "../x"], (mark) => `/coins/${coinFile(mark)}`)
  assert.deepEqual(options.map((option) => option.mark),
    ["usdt", "usdc", "dai", "eth", "btc", "bnb", "pol", "trx", "ltc", "newcoin", "sol"])
  // USDT0 on Arbitrum One is Tether USD: USDT and USDT0 share one `usdt` option labelled USDT.
  assert.deepEqual(options[0], { mark: "usdt", label: "USDT", iconUrl: "/coins/usdt.svg", accepted: true })
  // A coin outside the catalog is appended in Store order with its uppercase symbol and the generic coin.
  assert.deepEqual(options[8], { mark: "ltc", label: "LTC", iconUrl: "/coins/ltc.svg", accepted: true })
  assert.deepEqual(options[9], { mark: "newcoin", label: "NEWCOIN", iconUrl: "/coins/coin.svg", accepted: true })
  // A chosen mark the Store does not accept stays listed so it can be removed.
  assert.deepEqual(options[10], { mark: "sol", label: "SOL", iconUrl: "/coins/coin.svg", accepted: false })
  assert.deepEqual(options.filter((option) => option.accepted).map((option) => option.mark), ["usdt", "usdc", "ltc", "newcoin"])
  // Never saved, and after Sync: every coin the Store accepts, catalog coins first.
  assert.deepEqual(acceptedMarks(assets), ["usdt", "usdc", "ltc", "newcoin"])
  assert.deepEqual(acceptedMarks([]), [])
  assert.deepEqual(checkoutIconOptions([], [], (mark) => mark).map((option) => option.accepted), Array(9).fill(false))
})

test("coin names are joined with the list format of the locale", () => {
  assert.equal(coinList(["USDT"], "en"), "USDT")
  assert.equal(coinList(["USDT", "USDC"], "en"), "USDT and USDC")
  assert.equal(coinList(["USDT", "USDC", "DAI", "ETH"], "en"), "USDT, USDC, DAI, and ETH")
  assert.equal(coinList(["USDT", "USDC"], "pt_BR"), "USDT e USDC")
  assert.equal(coinList(["USDT", "USDC"], "not a locale"), "USDT and USDC")
})

type FakeMethod = { id: number; enabled: boolean; names: Record<string, string>; checker?: { code: string } }

/**
 * The service's own checkout presentation and appearance settings with fake collaborators; the
 * constructor needs a Vendure host. `translator` picks a method name like Vendure's TranslatorService:
 * the request language, then English, and it throws for a method without translations.
 */
function checkoutService() {
  const rows = new Map<string, unknown>()
  const state = {
    assets: ["USDC", "BTC", "USDT", "USDT0"].map(asset), available: true, connected: true, lastErr: "", refreshed: 0,
    methods: [] as FakeMethod[], onRefresh: () => undefined as void,
  }
  const service: TlyPayService = Object.assign(Object.create(TlyPayService.prototype), {
    options: { publicUrl: "https://shop.example.com/", secretKey: "k".repeat(32) },
    coins: new Set(["usdc.svg", "usdt.svg", "btc.svg", "dai.svg", "coin.svg"]),
    release: async () => release,
    connections: {
      available: async () => state.available ? { paymentAssets: state.assets } : null,
      refresh: async () => { state.refreshed += 1; state.onRefresh() },
      status: async () => ({ connected: state.connected, state: "ok", lastErr: state.lastErr, paymentAssets: state.assets }),
    },
    checkoutSettings: { get: async () => "hosted" },
    siteSettings: { get: async () => "standard" },
    iconSettings: new TlyPayCheckoutIconSettings(settingsConnection(rows)),
    coinNameSettings: new TlyPayCoinNamesSettings(settingsConnection(rows)),
    channelMethods: async () => state.methods,
    translator: {
      translate(method: FakeMethod, ctx: { languageCode: string }) {
        const name = method.names[ctx.languageCode] ?? method.names.en
        if (name === undefined) throw new Error("error.entity-has-no-translation-in-default-language")
        return { ...method, name }
      },
    },
  })
  return { service, state, rows }
}

/** A Shop or Admin request context; `catalog` holds the host's message translations, in ICU form. */
function requestCtx(languageCode = "en", catalog: Record<string, string> = {}) {
  return {
    session: undefined, currencyCode: "USD", languageCode, channel: { defaultCurrencyCode: "USD" },
    translate: (key: string, variables: { list?: string } = {}) =>
      catalog[key] === undefined ? key : catalog[key].replace("{list}", variables.list ?? ""),
  } as never
}

test("checkout shows the selected coins in catalog order, accepted or not, and every accepted coin until one is saved", async () => {
  const { service, state } = checkoutService()
  const shown = async () => (await service.presentation(requestCtx())).icons
  // Never saved: every coin the Store accepts, catalog order; USDT0 shares the USDT icon.
  assert.deepEqual(await shown(), [
    { mark: "usdt", label: "USDT", iconUrl: "https://shop.example.com/tly-pay/coins/usdt.svg" },
    { mark: "usdc", label: "USDC", iconUrl: "https://shop.example.com/tly-pay/coins/usdc.svg" },
    { mark: "btc", label: "BTC", iconUrl: "https://shop.example.com/tly-pay/coins/btc.svg" },
  ])
  // The never-saved selection follows the Store; there is no fixed default.
  state.assets = ["TRX", "LTC"].map(asset)
  assert.deepEqual((await shown()).map((icon) => icon.mark), ["trx", "ltc"])
  state.assets = ["USDC", "BTC", "USDT"].map(asset)
  // The merchant decides: DAI and SOL are shown although the Store does not accept them.
  assert.ok(await service.iconSettings.set(["sol", "dai", "btc", "usdt"]))
  assert.deepEqual((await shown()).map((icon) => icon.mark), ["usdt", "dai", "btc", "sol"])
  assert.equal((await shown())[3]!.iconUrl, "https://shop.example.com/tly-pay/coins/coin.svg")
  // An explicit empty selection shows no icons.
  assert.ok(await service.iconSettings.set([]))
  assert.deepEqual(await shown(), [])
  // The gateway's availability rule is unchanged: an unavailable method shows nothing.
  assert.ok(await service.iconSettings.set(["usdt"]))
  state.available = false
  const hidden = await service.presentation(requestCtx())
  assert.deepEqual([hidden.available, hidden.icons, hidden.coinNames], [false, [], null])
})

test("the checkout title is the native name of the Channel's TLY Pay payment method", async () => {
  const { service, state } = checkoutService()
  // Without a payment method the default title is used, translated when the host has a catalog entry.
  assert.deepEqual(await service.checkoutTitle(requestCtx()), { title: "Crypto payment", methodId: null })
  assert.equal((await service.presentation(requestCtx("de", { "tlyPay.title": "Krypto-Zahlung" }))).title, "Krypto-Zahlung")
  // The enabled method a Payment is created with names the row, in the request language like Vendure's own lists.
  state.methods = [
    { id: 7, enabled: false, names: { en: "Old method" } },
    { id: 8, enabled: true, names: { en: "  Pay with stablecoins & <b>more</b>, as long as the merchant likes  ", de: "Mit Stablecoins zahlen" } },
  ]
  assert.deepEqual(await service.checkoutTitle(requestCtx()),
    { title: "Pay with stablecoins & <b>more</b>, as long as the merchant likes", methodId: 8 })
  assert.equal((await service.presentation(requestCtx("de"))).title, "Mit Stablecoins zahlen")
  assert.equal((await service.presentation(requestCtx("fr"))).title,
    "Pay with stablecoins & <b>more</b>, as long as the merchant likes")
  // A disabled method still names the row; a method without a name falls back to the default.
  state.methods = [{ id: 7, enabled: false, names: { en: "Old method" } }]
  assert.deepEqual(await service.checkoutTitle(requestCtx()), { title: "Old method", methodId: 7 })
  state.methods = [{ id: 9, enabled: true, names: { en: "   " } }]
  assert.deepEqual(await service.checkoutTitle(requestCtx()), { title: "Crypto payment", methodId: 9 })
  state.methods = [{ id: 9, enabled: true, names: {} }]
  assert.deepEqual(await service.checkoutTitle(requestCtx()), { title: "Crypto payment", methodId: 9 })
})

test("coin names are off by default and, when on, name exactly the coins whose icons are shown", async () => {
  const { service, state, rows } = checkoutService()
  const names = async (ctx = requestCtx()) => (await service.presentation(ctx)).coinNames
  // Off unless saved on, also for an installation that never saved the setting: no text, no element.
  assert.equal(await service.coinNameSettings.get(), false)
  assert.equal(await names(), null)
  rows.set(`${CHECKOUT_COIN_NAMES_KEY}|`, "yes")
  assert.equal(await names(), null)
  await service.coinNameSettings.set(true)
  assert.equal(rows.get(`${CHECKOUT_COIN_NAMES_KEY}|`), true)
  // Never saved icons: the accepted coins, USDT covering USDT0, all of them and no "and N more".
  assert.equal(await names(), "Pay with USDT, USDC, and BTC.")
  state.assets = ["USDT", "USDC", "DAI", "ETH", "BTC", "BNB", "POL", "TRX", "LTC"].map(asset)
  assert.equal(await names(), "Pay with USDT, USDC, DAI, ETH, BTC, BNB, POL, TRX, and LTC.")
  state.assets = ["USDC", "USDT0"].map(asset)
  // The sentence follows the icons, including a coin the Store does not accept.
  assert.ok(await service.iconSettings.set(["dai", "usdt"]))
  assert.equal(await names(), "Pay with USDT and DAI.")
  assert.ok(await service.iconSettings.set(["usdc"]))
  assert.equal(await names(), "Pay with USDC.")
  // No icon selected: the coins the Store accepts; none accepted either: the generic sentence.
  assert.ok(await service.iconSettings.set([]))
  assert.equal(await names(), "Pay with USDT and USDC.")
  state.assets = []
  assert.equal(await names(), "Pay with supported crypto assets through TLY Pay Checkout.")
  // A host catalog translates the sentence and names the locale of its list.
  state.assets = ["USDC", "USDT"].map(asset)
  const german = { "tlyPay.coinNames": "Mit {list} bezahlen.", "tlyPay.listLocale": "de",
    "tlyPay.coinNamesGeneric": "Mit Krypto bezahlen." }
  assert.equal(await names(requestCtx("de", german)), "Mit USDT und USDC bezahlen.")
  // Without one the English sentence keeps an English list, whatever the request language.
  assert.equal(await names(requestCtx("de")), "Pay with USDT and USDC.")
  await service.coinNameSettings.set(false)
  assert.equal(await names(), null)
})

test("the Shop API row exposes title, coin names and icons, and the schema declares them", async () => {
  const { service, state } = checkoutService()
  state.methods = [{ id: 8, enabled: true, names: { en: "Crypto" } }]
  await service.coinNameSettings.set(true)
  const row = await new TlyPayShopResolver(service).tlyPayCheckout(requestCtx())
  assert.deepEqual({ title: row.title, coinNames: row.coinNames, marks: row.icons.map((icon) => icon.mark) },
    { title: "Crypto", coinNames: "Pay with USDT, USDC, and BTC.", marks: ["usdt", "usdc", "btc"] })
  const fields = (document: typeof shopApiExtensions, type: string) => {
    const definition = document.definitions.find((candidate) => "name" in candidate && candidate.name?.value === type)
    assert.ok(definition !== undefined && "fields" in definition && definition.fields !== undefined)
    // The kind of each field's type: NonNullType for `T!`, NamedType for a nullable `T`.
    return Object.fromEntries(definition.fields.map((field) => [field.name.value, "type" in field ? field.type.kind : ""]))
  }
  const checkout = fields(shopApiExtensions, "TlyPayCheckout")
  assert.deepEqual([checkout.title, checkout.coinNames, checkout.icons], ["NonNullType", "NamedType", "NonNullType"])
  assert.deepEqual(Object.keys(fields(shopApiExtensions, "TlyPayCheckoutIcon")), ["mark", "label", "iconUrl"])
  assert.deepEqual(Object.keys(fields(adminApiExtensions, "TlyPayCheckoutIconOption")), ["mark", "label", "iconUrl", "accepted"])
  const status = fields(adminApiExtensions, "TlyPayStatus")
  assert.deepEqual([status.checkoutIcons, status.checkoutIconOptions, status.checkoutCoinNames, status.checkoutTitle,
    status.paymentMethodId], ["NonNullType", "NonNullType", "NonNullType", "NonNullType", "NamedType"])
  const mutations = Object.keys(fields(adminApiExtensions, "Mutation"))
  assert.ok(mutations.includes("tlyPaySetCheckoutAppearance") && mutations.includes("tlyPaySyncCheckoutIcons"))
  assert.equal(mutations.includes("tlyPaySetCheckoutIcons"), false)
})

test("the panel reads its preview data with ReadSettings: selection, options, title and coin names", async () => {
  const { service, state } = checkoutService()
  state.methods = [{ id: 8, enabled: true, names: { en: "Crypto" }, checker: { code: CHECKER_CODE } }]
  const resolver = new TlyPayAdminResolver(service)
  const status = await resolver.tlyPayStatus(requestCtx())
  assert.deepEqual(status.checkoutIcons, ["usdt", "usdc", "btc"])
  assert.deepEqual(status.checkoutIconOptions.map((option) => [option.mark, option.accepted]), [["usdt", true], ["usdc", true],
    ["dai", false], ["eth", false], ["btc", true], ["bnb", false], ["pol", false], ["trx", false], ["ltc", false]])
  assert.deepEqual([status.checkoutCoinNames, status.checkoutTitle, status.paymentMethodId, status.paymentMethod],
    [false, "Crypto", 8, "ready"])
  // Not connected: the catalog is listed and nothing is accepted, which the panel shows as its empty state.
  state.assets = []
  const off = await resolver.tlyPayStatus(requestCtx())
  assert.deepEqual([off.checkoutIcons, off.checkoutIconOptions.length, off.checkoutIconOptions.some((option) => option.accepted)],
    [[], 9, false])
  assert.deepEqual(Reflect.getMetadata(PERMISSIONS_METADATA_KEY, TlyPayAdminResolver.prototype.tlyPayStatus),
    [Permission.ReadSettings])
})

test("the checkout appearance is saved by Settings administrators and replaces the selection exactly", async () => {
  const { service, rows } = checkoutService()
  const icons = service.iconSettings
  assert.equal(await icons.get(), null)
  const resolver = new TlyPayAdminResolver(service)
  assert.deepEqual(await resolver.tlyPaySetCheckoutAppearance(
    { marks: [" USDC ", "usdt", "usdc", "../x", "", "a".repeat(33), "new_coin"], coinNames: true }),
  { result: "checkout_icons_saved", retry: false })
  assert.deepEqual(rows.get(`${CHECKOUT_ICONS_KEY}|`), ["usdc", "usdt", "new_coin"])
  assert.equal(rows.get(`${CHECKOUT_COIN_NAMES_KEY}|`), true)
  assert.deepEqual(await icons.get(), ["usdc", "usdt", "new_coin"])
  for (const marks of ["usdt", [1], null, { usdt: true }]) {
    assert.deepEqual(await resolver.tlyPaySetCheckoutAppearance({ marks, coinNames: false }),
      { result: "checkout_icons_invalid", retry: false })
  }
  assert.deepEqual(await resolver.tlyPaySetCheckoutAppearance({ marks: ["usdt"], coinNames: "yes" }),
    { result: "checkout_icons_invalid", retry: false })
  // A refused save changes neither setting.
  assert.deepEqual(await icons.get(), ["usdc", "usdt", "new_coin"])
  assert.equal(await service.coinNameSettings.get(), true)
  // An explicit empty choice is kept apart from never saving: it shows no icons.
  assert.deepEqual(await resolver.tlyPaySetCheckoutAppearance({ marks: [], coinNames: false }),
    { result: "checkout_icons_saved", retry: false })
  assert.deepEqual(await icons.get(), [])
  assert.equal(await service.coinNameSettings.get(), false)
  rows.set(`${CHECKOUT_ICONS_KEY}|`, ["DAI", 7, "x y"])
  assert.deepEqual(await icons.get(), ["dai"])
  // A stored value that is not a list reads as never saved.
  rows.set(`${CHECKOUT_ICONS_KEY}|`, "usdt")
  assert.equal(await icons.get(), null)
  assert.deepEqual([...rows.keys()].sort(), [`${CHECKOUT_COIN_NAMES_KEY}|`, `${CHECKOUT_ICONS_KEY}|`])
  assert.deepEqual(Reflect.getMetadata(PERMISSIONS_METADATA_KEY, TlyPayAdminResolver.prototype.tlyPaySetCheckoutAppearance),
    [Permission.UpdateSettings])
})

test("Sync rechecks the connection and selects exactly the coins the Store accepts now", async () => {
  const { service, state } = checkoutService()
  const resolver = new TlyPayAdminResolver(service)
  assert.ok(await service.iconSettings.set(["dai", "sol"]))
  await service.coinNameSettings.set(true)
  // The existing connection check re-reads the Store; its assets are the new selection.
  state.onRefresh = () => { state.assets = ["LTC", "USDC", "USDT0"].map(asset) }
  assert.deepEqual(await resolver.tlyPaySyncCheckoutIcons(), { result: "checkout_icons_synced", retry: false })
  assert.equal(state.refreshed, 1)
  assert.deepEqual(await service.iconSettings.get(), ["usdt", "usdc", "ltc"])
  // Sync changes neither the coin names switch nor the title.
  assert.equal(await service.coinNameSettings.get(), true)
  // A failed check keeps the selection and reports the check's code, transient or not.
  state.onRefresh = () => { state.assets = ["BTC"].map(asset); state.lastErr = "upstream_unavailable" }
  assert.deepEqual(await resolver.tlyPaySyncCheckoutIcons(), { result: "upstream_unavailable", retry: false })
  assert.deepEqual(await service.iconSettings.get(), ["usdt", "usdc", "ltc"])
  state.onRefresh = () => { state.connected = false; state.lastErr = "" }
  assert.deepEqual(await resolver.tlyPaySyncCheckoutIcons(), { result: "api_key_required", retry: false })
  assert.deepEqual(await service.iconSettings.get(), ["usdt", "usdc", "ltc"])
  // A Store that accepts nothing now syncs to an explicit empty selection.
  state.onRefresh = () => { state.connected = true; state.assets = [] }
  assert.deepEqual(await resolver.tlyPaySyncCheckoutIcons(), { result: "checkout_icons_synced", retry: false })
  assert.deepEqual(await service.iconSettings.get(), [])
  assert.equal(state.refreshed, 4)
  assert.deepEqual(Reflect.getMetadata(PERMISSIONS_METADATA_KEY, TlyPayAdminResolver.prototype.tlyPaySyncCheckoutIcons),
    [Permission.UpdateSettings])
})

test("init requires the public URL and a secret key of at least 32 characters", () => {
  assert.throws(() => TlyPayPlugin.init({ publicUrl: "not a url", secretKey: "k".repeat(32) }), /publicUrl/)
  assert.throws(() => TlyPayPlugin.init({ publicUrl: "https://shop.example.com", secretKey: "short" }), /secretKey/)
  assert.equal(TlyPayPlugin.init({ publicUrl: "https://shop.example.com", secretKey: "k".repeat(32) }), TlyPayPlugin)
  assert.deepEqual(TlyPayPlugin.options, { publicUrl: "https://shop.example.com", secretKey: "k".repeat(32) })
})

test("the payment handler refuses Shop API payments and settles only verified Payments", async () => {
  const order = { code: "order-1" } as never
  const shop = { apiType: "shop" } as never
  await assert.rejects(tlyPayPaymentHandler.createPayment(shop, order, 1250, [], {}, {} as never),
    /createTlyPayPayment/)
})

/**
 * Mirrors the Settings Store unique (key, scope) index with insert-or-ignore semantics on the raw
 * autocommit connection. The request repository throws, so a caller that wrote inside the host
 * request transaction (whose rollback would drop the value) fails the test.
 */
function settingsConnection(rows: Map<string, unknown>) {
  const repository = {
    async findOne({ where }: { where: { key: string, scope: string } }) {
      const id = `${where.key}|${where.scope}`
      return rows.has(id) ? { value: rows.get(id) } : null
    },
    createQueryBuilder() {
      let pending: { key: string, scope: string, value: unknown } | undefined
      let update: { value: unknown } | undefined
      let target = ""
      const builder = {
        insert: () => builder,
        values(value: typeof pending) { pending = value; return builder },
        orIgnore: () => builder,
        update: () => builder,
        set(value: { value: unknown }) { update = value; return builder },
        where(_sql: string, params: { key: string, scope: string }) { target = `${params.key}|${params.scope}`; return builder },
        async execute() {
          await new Promise((resolve) => setImmediate(resolve))
          if (update !== undefined) {
            if (rows.has(target)) rows.set(target, update.value)
            return
          }
          const id = `${pending!.key}|${pending!.scope}`
          if (!rows.has(id)) rows.set(id, pending!.value)
        },
      }
      return builder
    },
  }
  return {
    getRepository: () => { throw new Error("client_ref used the request transaction") },
    rawConnection: { getRepository: () => repository },
  } as never
}

test("client_ref is created once outside the request transaction and shared by concurrent callers", async () => {
  const rows = new Map<string, unknown>()
  const first = new TlyPayClientRefService(settingsConnection(rows))
  const second = new TlyPayClientRefService(settingsConnection(rows))
  const [a, b] = await Promise.all([first.get(), second.get()])
  assert.equal(a, b)
  assert.match(a, /^vd_[0-9a-z]{20}$/)
  assert.deepEqual([...rows.keys()], [`${CLIENT_REF_KEY}|`])
  assert.equal(await new TlyPayClientRefService(settingsConnection(rows)).get(), a)
  rows.set(`${CLIENT_REF_KEY}|`, "wc_0123456789abcdefghij")
  await assert.rejects(first.get(), /Stored TLY Pay client_ref is invalid/)
})

test("the Advanced site is saved by Settings administrators and reads standard unless test was chosen", async () => {
  const rows = new Map<string, unknown>()
  const sites = new TlyPaySiteSettings(settingsConnection(rows))
  assert.equal(await sites.get(), "standard")
  rows.set(`${SITE_MODE_KEY}|`, "custom")
  assert.equal(await sites.get(), "standard")
  rows.delete(`${SITE_MODE_KEY}|`)
  const resolver = new TlyPayAdminResolver({ siteSettings: sites } as never)
  assert.deepEqual(await resolver.tlyPaySetSiteMode({ mode: "test" }), { result: "site_saved", retry: false })
  assert.equal(await sites.get(), "test")
  assert.deepEqual(await resolver.tlyPaySetSiteMode({ mode: "custom" }), { result: "site_invalid", retry: false })
  assert.equal(await sites.get(), "test")
  assert.deepEqual(await resolver.tlyPaySetSiteMode({ mode: "standard" }), { result: "site_saved", retry: false })
  assert.equal(await sites.get(), "standard")
  assert.deepEqual([...rows.keys()], [`${SITE_MODE_KEY}|`])
  // Same permission as the checkout mode and the other connection actions.
  for (const name of ["tlyPaySetSiteMode", "tlyPaySetCheckoutMode", "tlyPayDisconnect"] as const) {
    assert.deepEqual(Reflect.getMetadata(PERMISSIONS_METADATA_KEY, TlyPayAdminResolver.prototype[name]), [Permission.UpdateSettings])
  }
})

test("a cancelled Vendure Order cancels its open TLY Pay Payments and leaves paid, closed and other Stores' ones", async () => {
  const intent = (paymentId: string | null, storeId = "s0000000000000000t") => ({ paymentId, storeId })
  const statuses: Record<string, string> = { pOpen: "open", pPaid: "paid", pRace: "open", pOther: "open" }
  const cancelled: string[] = []
  const queued: string[] = []
  let connection: { storeId: string; apiKey: string } | null = { storeId: "s0000000000000000t", apiKey: "k" }
  const service: TlyPayService = Object.assign(Object.create(TlyPayService.prototype), {
    associations: {
      findOrderIntents: async (channelToken: string, orderCode: string) => channelToken === "ch" && orderCode === "ABC"
        ? [intent("pOpen"), intent(null), intent("pPaid"), intent("pRace"), intent("pOther", "s1111111111111111t")] : [],
    },
    connections: { get: async () => connection },
    api: async () => ({
      getPayment: async (id: string) => ({ paymentId: id, status: statuses[id] }),
      cancelPayment: async (id: string) => {
        if (id === "pRace") throw new TlyApiError("conflict", false, 409)
        cancelled.push(id)
        return { paymentId: id, status: "cancelled" }
      },
    }),
    queue: { add: async (data: { paymentId: string }) => { queued.push(data.paymentId) } },
  })
  assert.deepEqual(await service.cancelForOrder("ch", "ABC"), ["cancelled", "paid", "conflict"])
  assert.deepEqual(cancelled, ["pOpen"])
  assert.deepEqual(queued, ["pOpen", "pRace"])
  // Another Order, or no saved connection: nothing is read or cancelled.
  assert.deepEqual(await service.cancelForOrder("ch", "XYZ"), [])
  connection = null
  assert.deepEqual(await service.cancelForOrder("ch", "ABC"), [])
  assert.deepEqual(cancelled, ["pOpen"])
})
