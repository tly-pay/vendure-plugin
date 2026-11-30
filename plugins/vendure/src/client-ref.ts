import { SettingsStoreEntry, TransactionalConnection } from "@vendure/core"
import { CLIENT_REF, generateClientRef } from "./contracts"
import { SITE_MODES, SiteMode, siteMode } from "./release-config"

export const CLIENT_REF_NAMESPACE = "tlyPay"
export const CLIENT_REF_FIELD = "clientRef"
/**
 * Settings store key of the plugin's site identity (`tlyPay.clientRef`), readable by SuperAdmin only.
 * @category Settings
 */
export const CLIENT_REF_KEY = `${CLIENT_REF_NAMESPACE}.${CLIENT_REF_FIELD}`
const GLOBAL_SCOPE = ""

/**
 * Keeps this installation's `client_ref` in the Vendure Settings Store, apart from the API Key and
 * Webhook Secrets, so changing or reconnecting them keeps it. Reads and the first insert use the raw
 * autocommit connection, outside any host request transaction: a request that rolls back after the
 * Payment was created cannot lose the value, and a caller whose insert is ignored reads the committed
 * winner.
 * @category Services
 */
export class TlyPayClientRefService {
  constructor(private readonly connection: TransactionalConnection) {}

  async get(): Promise<string> {
    const repository = this.connection.rawConnection.getRepository(SettingsStoreEntry)
    const stored = await read(repository)
    if (stored !== null) return stored
    await repository.createQueryBuilder()
      .insert().values(new SettingsStoreEntry({ key: CLIENT_REF_KEY, scope: GLOBAL_SCOPE, value: generateClientRef() }))
      .orIgnore().execute()
    const created = await read(repository)
    if (created === null) throw new TypeError("TLY Pay client_ref was not persisted")
    return created
  }
}

interface SettingsReader {
  findOne(options: { where: { key: string, scope: string } }): Promise<SettingsStoreEntry | null>
}

async function read(repository: SettingsReader): Promise<string | null> {
  const entry = await repository.findOne({ where: { key: CLIENT_REF_KEY, scope: GLOBAL_SCOPE } })
  if (entry === null) return null
  if (typeof entry.value !== "string" || !CLIENT_REF.test(entry.value)) {
    throw new TypeError("Stored TLY Pay client_ref is invalid")
  }
  return entry.value
}

export const CHECKOUT_MODE_FIELD = "checkoutMode"
/**
 * Settings store key of the checkout mode, `hosted` (default) or `embedded`.
 * @category Settings
 */
export const CHECKOUT_MODE_KEY = `${CLIENT_REF_NAMESPACE}.${CHECKOUT_MODE_FIELD}`
export const CHECKOUT_MODES = ["hosted", "embedded"] as const
export type CheckoutModeSetting = typeof CHECKOUT_MODES[number]
/** Vendure storefronts are headless, so new Payments use Hosted Checkout until the merchant opts in. */
export const DEFAULT_CHECKOUT_MODE: CheckoutModeSetting = "hosted"

/**
 * Keeps the checkout mode of new Payments in the Settings Store. It is independent of the connection,
 * so Disconnect keeps it; an existing intent keeps the mode it was created with.
 * @category Services
 */
export class TlyPayCheckoutSettings {
  constructor(private readonly connection: TransactionalConnection) {}

  async get(): Promise<CheckoutModeSetting> {
    const entry = await this.connection.rawConnection.getRepository(SettingsStoreEntry)
      .findOne({ where: { key: CHECKOUT_MODE_KEY, scope: GLOBAL_SCOPE } })
    return CHECKOUT_MODES.includes(entry?.value) ? entry!.value as CheckoutModeSetting : DEFAULT_CHECKOUT_MODE
  }

  async set(mode: string): Promise<boolean> {
    if (!(CHECKOUT_MODES as readonly string[]).includes(mode)) return false
    await saveSetting(this.connection, CHECKOUT_MODE_KEY, mode)
    return true
  }
}

export const CHECKOUT_ICONS_FIELD = "checkoutIcons"
/**
 * Settings store key of the coin icons shown under the payment method.
 * @category Settings
 */
export const CHECKOUT_ICONS_KEY = `${CLIENT_REF_NAMESPACE}.${CHECKOUT_ICONS_FIELD}`
/** A checkout icon mark: the lowercase key of a bundled coin icon. */
export const ICON_MARK = /^[a-z0-9_]{1,32}$/

/** Trimmed lowercase marks that match `ICON_MARK`, without duplicates, in their first order. */
function marks(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim().toLowerCase()).filter((value) => ICON_MARK.test(value)))]
}

/**
 * Keeps the checkout icon marks chosen in Settings > Checkout appearance in the Settings Store as a JSON
 * array. A missing entry means the merchant never chose and reads as null, which checkout resolves to
 * every coin the Store accepts; an empty array shows no icons. A saved mark is shown whether or not the
 * Store accepts it.
 * @category Services
 */
export class TlyPayCheckoutIconSettings {
  constructor(private readonly connection: TransactionalConnection) {}

  /** The saved marks, or null while no choice was saved. */
  async get(): Promise<string[] | null> {
    const entry = await this.connection.rawConnection.getRepository(SettingsStoreEntry)
      .findOne({ where: { key: CHECKOUT_ICONS_KEY, scope: GLOBAL_SCOPE } })
    if (entry === null || !Array.isArray(entry.value)) return null
    return marks(entry.value.filter((value: unknown): value is string => typeof value === "string"))
  }

  /** Replaces the choice with the sanitized marks; false when the input is not a list of strings. */
  async set(input: unknown): Promise<boolean> {
    if (!Array.isArray(input) || input.some((value) => typeof value !== "string")) return false
    await saveSetting(this.connection, CHECKOUT_ICONS_KEY, marks(input))
    return true
  }
}

export const CHECKOUT_COIN_NAMES_FIELD = "checkoutCoinNames"
/**
 * Settings store key of the sentence that names the accepted coins.
 * @category Settings
 */
export const CHECKOUT_COIN_NAMES_KEY = `${CLIENT_REF_NAMESPACE}.${CHECKOUT_COIN_NAMES_FIELD}`

/**
 * Keeps the "Show coin names under the title" switch of Settings > Checkout appearance in the Settings
 * Store. It is off unless saved on, so checkout shows no text under the title by default.
 * @category Services
 */
export class TlyPayCoinNamesSettings {
  constructor(private readonly connection: TransactionalConnection) {}

  async get(): Promise<boolean> {
    const entry = await this.connection.rawConnection.getRepository(SettingsStoreEntry)
      .findOne({ where: { key: CHECKOUT_COIN_NAMES_KEY, scope: GLOBAL_SCOPE } })
    return entry?.value === true
  }

  async set(shown: boolean): Promise<void> {
    await saveSetting(this.connection, CHECKOUT_COIN_NAMES_KEY, shown)
  }
}

export const SITE_MODE_FIELD = "siteMode"
export const SITE_MODE_KEY = `${CLIENT_REF_NAMESPACE}.${SITE_MODE_FIELD}`

/**
 * Keeps the TLY Pay site of Settings > Advanced in the Settings Store. Changing it keeps the saved
 * connection; a connection saved for the other site is not used until the store connects again.
 */
export class TlyPaySiteSettings {
  constructor(private readonly connection: TransactionalConnection) {}

  async get(): Promise<SiteMode> {
    const entry = await this.connection.rawConnection.getRepository(SettingsStoreEntry)
      .findOne({ where: { key: SITE_MODE_KEY, scope: GLOBAL_SCOPE } })
    return siteMode(entry?.value)
  }

  async set(mode: string): Promise<boolean> {
    if (!(SITE_MODES as readonly string[]).includes(mode)) return false
    await saveSetting(this.connection, SITE_MODE_KEY, mode)
    return true
  }
}

/** Inserts or updates one global Settings Store entry (a JSON value) on the raw autocommit connection. */
async function saveSetting(connection: TransactionalConnection, key: string,
  value: string | string[] | boolean): Promise<void> {
  const repository = connection.rawConnection.getRepository(SettingsStoreEntry)
  const entry = await repository.findOne({ where: { key, scope: GLOBAL_SCOPE } })
  if (entry === null) {
    await repository.createQueryBuilder().insert()
      .values(new SettingsStoreEntry({ key, scope: GLOBAL_SCOPE, value })).orIgnore().execute()
  }
  await repository.createQueryBuilder().update(SettingsStoreEntry).set({ value: value as never })
    .where("key = :key AND scope = :scope", { key, scope: GLOBAL_SCOPE }).execute()
}
