import { isIP } from "node:net"
import { API_KEY, PaymentAsset, StoreContext, WEBHOOK_ENDPOINT_ID, WEBHOOK_SECRET } from "./contracts"
import { ExchangedCredentials, PublicApiClient, TlyApiError } from "./public-api"
import { RecordConflict, SealedRecords, Snapshot } from "./records"
import { ReleaseConfig } from "./release-config"
import { SealedValueUnreadable } from "./secret-box"

/**
 * Path suffixes registered for Vendure in the platform connection registry.
 * @category Connection
 */
export const CALLBACK_PATH = "/tly-pay/connect/return"
/**
 * REST route that receives TLY Pay Webhooks, under the host's public URL.
 * @category Connection
 */
export const WEBHOOK_PATH = "/tly-pay/webhook"

/**
 * The saved account connection; sealed at rest because it holds the API Key and Webhook Secrets.
 * `apiOrigin` is the API Origin of the site it was saved for.
 */
export type Connection = {
  apiOrigin: string
  apiKey: string
  endpointId: string
  webhookSecret: string
  pendingWebhookSecret: string
  webhookUrl: string
  storeId: string
  displayName: string
  storeStatus: string
  sourceKind: string
  sourceCurrency: string
  sourceDecimals: number
  merchantDomain: string
  paymentsReady: boolean
  paymentAssets: PaymentAsset[]
  /** False only after a definitive rejection; a transient failure keeps it. */
  ready: boolean
  lastErr: string
  validatedAt: number
  /** Earlier connection check requested after a transient failure (Unix seconds), or null. */
  earlyCheckAt: number | null
}

/**
 * A connection or Store validation outcome with a stable, non-sensitive code shown by the Dashboard.
 * `retryable` keeps a saved connection ready and asks for an earlier check; `rejected` marks a
 * definitive 4xx rejection of the request.
 */
export class ConnectionError extends Error {
  constructor(readonly code: string, readonly retryable = false, readonly retryAfterSecs: number | null = null,
    readonly rejected = false) {
    super(code)
  }

  static fromApi(err: TlyApiError, code?: string): ConnectionError {
    return new ConnectionError(code ?? err.code, err.retryable, err.retryAfterSecs,
      !err.retryable && err.httpStatus !== null && err.httpStatus >= 400 && err.httpStatus < 500)
  }
}

/**
 * Browser-safe connection view without Secrets. `state`: off, ok, pending (wallet setup needed) or warn.
 * @category Connection
 */
export type ConnectionStatus = {
  connected: boolean
  state: "off" | "ok" | "pending" | "warn"
  displayName: string
  storeId: string
  currency: string
  merchantDomain: string
  paymentsReady: boolean
  paymentAssets: PaymentAsset[]
  lastErr: string
  /** Ready, but the latest check failed transiently; checkout stays available. */
  unverified: boolean
  validatedAt: number
  webhookUrl: string
}

/**
 * The exact callback and Webhook URLs under the host's public URL, as the registry requires them.
 * @category Connection
 */
export function connectionUrls(publicUrl: string): { callback: string; webhook: string } {
  let url: URL
  try { url = new URL(publicUrl) } catch { throw new ConnectionError("https_required") }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash
    || url.port !== "" && url.port !== "443" || isIP(url.hostname.replace(/^\[|\]$/g, "")) !== 0
    || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(url.hostname)) {
    throw new ConnectionError("https_required")
  }
  const base = `${url.origin}${url.pathname.replace(/\/+$/, "")}`
  return { callback: base + CALLBACK_PATH, webhook: base + WEBHOOK_PATH }
}

export type ConnectionDeps = {
  records: SealedRecords
  /** The release constants with the Origins of the site in effect, or null for an incomplete release. */
  release: () => Promise<ReleaseConfig | null>
  publicUrl: string
  api: (apiKey: string, release: ReleaseConfig) => PublicApiClient
  nowSecs?: () => number
}

/**
 * Installs, rechecks and withdraws the connection of this Vendure installation.
 *
 * Install validates the exchanged credentials against `GET /v1/store` and the Webhook Endpoint, saves
 * them and synchronizes the signing Secrets (saved before they are acknowledged). The check runs
 * hourly and when the Dashboard opens the Settings tab. Only a definitive rejection (credentials,
 * Store, currency, Endpoint binding) withdraws checkout; a transient failure (408, 425, 429, 5xx,
 * timeout, network) keeps the stored readiness, records the code and asks for an earlier check after
 * the announced `Retry-After` or the packaged payment recovery delay. A Store without a verified
 * wallet (`payments_ready: false`) stays connected but is not eligible at checkout until a later
 * check reads it as ready.
 *
 * A connection saved for the other TLY Pay site (Settings > Advanced) is kept but not used: it reads
 * as absent until the store connects again, which replaces it, or the site is switched back.
 */
export class ConnectionService {
  private readonly now: () => number

  constructor(private readonly deps: ConnectionDeps) {
    this.now = deps.nowSecs ?? (() => Math.floor(Date.now() / 1000))
  }

  release(): Promise<ReleaseConfig | null> {
    return this.deps.release()
  }

  urls(): { callback: string; webhook: string } {
    return connectionUrls(this.deps.publicUrl)
  }

  async api(apiKey = ""): Promise<PublicApiClient> {
    return this.client(await this.deps.release(), apiKey)
  }

  /**
   * The saved connection of the site in effect, or null; a value that cannot be decrypted or that was
   * saved for the other site reads as null.
   */
  async get(): Promise<Connection | null> {
    return (await this.snapshot(await this.deps.release()))?.data ?? null
  }

  /** Validates and installs exchanged credentials for the requested currency, then synchronizes Secrets. */
  async install(credentials: ExchangedCredentials, currency: string): Promise<void> {
    validateCredentials(credentials)
    const urls = this.urls()
    const release = await this.deps.release()
    const api = this.client(release, credentials.apiKey)
    const existing = await this.snapshot(release)
    let store: StoreContext
    let secrets: [string, string]
    try {
      store = await api.getStore()
      validateStore(store, currency)
      if (existing !== null && existing.data !== null && existing.data.storeId !== store.storeId) {
        throw new ConnectionError("store_identity_mismatch")
      }
      secrets = await verifySecrets(api, credentials.endpointId, credentials.webhookSecret,
        credentials.pendingWebhookSecret)
    } catch (error) {
      throw toConnectionError(error)
    }
    const connection: Connection = {
      apiOrigin: (release as ReleaseConfig).apiOrigin, apiKey: credentials.apiKey, endpointId: credentials.endpointId,
      webhookSecret: secrets[0], pendingWebhookSecret: secrets[1], webhookUrl: urls.webhook,
      ...storeFields(store), ready: true, lastErr: "", validatedAt: this.now(), earlyCheckAt: null,
    }
    try {
      if (existing !== null && existing.data !== null) {
        if (!await this.deps.records.replace("connection", existing, connection)) throw new ConnectionError("persistence_failed")
      } else {
        // Nothing usable is saved: no record, one sealed with another key or one of the other site.
        await this.deps.records.overwrite("connection", connection)
      }
    } catch (error) {
      if (error instanceof RecordConflict) throw new ConnectionError("persistence_failed")
      throw error
    }
    await this.synchronize()
  }

  /** Revalidates the saved connection without discarding it; see the class comment for the outcome. */
  async refresh(): Promise<void> {
    const release = await this.deps.release()
    const current = await this.snapshot(release)
    if (current === null || current.data === null) return
    let candidate: Connection
    try {
      candidate = await this.validate(current.data, release)
    } catch (error) {
      await this.recordFailure(current.data, toConnectionError(error), release)
      return
    }
    if (!await this.deps.records.replace("connection", current, candidate)) return
    try {
      await this.synchronize()
    } catch (error) {
      const latest = await this.get()
      if (latest !== null) await this.recordFailure(latest, toConnectionError(error), release)
    }
  }

  /** Whether an earlier check requested after a transient failure is due. */
  async earlyCheckDue(): Promise<boolean> {
    const connection = await this.get()
    return connection !== null && connection.earlyCheckAt !== null && connection.earlyCheckAt <= this.now()
  }

  /**
   * Saves the authoritative Secrets before acknowledging them, so TLY Pay can confirm a rotation only
   * after this shop accepted the new Secret.
   */
  async synchronize(): Promise<void> {
    const release = await this.deps.release()
    const current = await this.snapshot(release)
    if (current === null || current.data === null) throw new ConnectionError("api_key_required")
    const connection = current.data
    const api = this.client(release, connection.apiKey)
    try {
      const result = await api.synchronizeConnection(connection.endpointId, connection.webhookUrl,
        connection.pendingWebhookSecret || connection.webhookSecret, false)
      validateCredentials({ apiKey: connection.apiKey, endpointId: connection.endpointId,
        webhookSecret: result.webhookSecret, pendingWebhookSecret: result.pendingWebhookSecret })
      const candidate = { ...connection, ...result }
      if (!await this.deps.records.replace("connection", current, candidate)) {
        throw new ConnectionError("persistence_failed")
      }
      await api.synchronizeConnection(candidate.endpointId, candidate.webhookUrl,
        candidate.pendingWebhookSecret || candidate.webhookSecret, true)
    } catch (error) {
      throw toConnectionError(error)
    }
  }

  /** Forgets the local connection and any pending authorization; Payment records and `client_ref` stay. */
  async disconnect(): Promise<void> {
    await this.deps.records.delete("pending_connect")
    await this.deps.records.delete("connection")
  }

  /**
   * Whether checkout may offer the payment method: a complete release and a ready connection of an
   * active fiat Store in the order currency with a verified wallet.
   */
  async available(currency: string): Promise<Connection | null> {
    const connection = await this.get()
    return connection !== null && connection.ready && connection.paymentsReady && connection.storeStatus === "active"
      && connection.sourceKind === "fiat" && connection.sourceCurrency === currency ? connection : null
  }

  async status(): Promise<ConnectionStatus> {
    let snapshot: Snapshot<Connection | null> | null
    try {
      snapshot = await this.snapshot(await this.deps.release())
    } catch (error) {
      if (!(error instanceof SealedValueUnreadable)) throw error
      snapshot = { data: null, revision: 0 }
    }
    const empty: ConnectionStatus = { connected: false, state: "off", displayName: "", storeId: "", currency: "",
      merchantDomain: "", paymentsReady: false, paymentAssets: [], lastErr: "", unverified: false, validatedAt: 0,
      webhookUrl: "" }
    if (snapshot === null) return empty
    const binding = snapshot.data
    if (binding === null) return { ...empty, connected: true, state: "warn", lastErr: "connection_unreadable" }
    return {
      connected: true,
      state: !binding.ready ? "warn" : binding.paymentsReady ? "ok" : "pending",
      displayName: binding.displayName, storeId: binding.storeId, currency: binding.sourceCurrency,
      merchantDomain: binding.merchantDomain, paymentsReady: binding.paymentsReady,
      paymentAssets: binding.paymentAssets, lastErr: binding.lastErr,
      unverified: binding.ready && binding.lastErr !== "", validatedAt: binding.validatedAt,
      webhookUrl: binding.webhookUrl,
    }
  }

  /**
   * The stored record of the site in effect: null when absent, without a complete release or saved for
   * the other site; `data` is null when it exists but cannot be decrypted with the current key.
   */
  private async snapshot(release: ReleaseConfig | null): Promise<Snapshot<Connection | null> | null> {
    let stored: Snapshot<Connection> | null
    try {
      stored = await this.deps.records.read<Connection>("connection")
    } catch (error) {
      if (error instanceof SealedValueUnreadable) return { data: null, revision: -1 }
      throw error
    }
    return stored !== null && release !== null && stored.data.apiOrigin === release.apiOrigin ? stored : null
  }

  private client(release: ReleaseConfig | null, apiKey: string): PublicApiClient {
    if (release === null) throw new ConnectionError("connection_unavailable")
    return this.deps.api(apiKey, release)
  }

  private async validate(current: Connection, release: ReleaseConfig | null): Promise<Connection> {
    if (this.urls().webhook !== current.webhookUrl) throw new ConnectionError("webhook_url_changed")
    const api = this.client(release, current.apiKey)
    const store = await api.getStore()
    validateStore(store, current.sourceCurrency)
    if (store.storeId !== current.storeId) throw new ConnectionError("store_identity_mismatch")
    const [active, pending] = await verifySecrets(api, current.endpointId, current.webhookSecret,
      current.pendingWebhookSecret)
    return { ...current, ...storeFields(store), webhookSecret: active, pendingWebhookSecret: pending, ready: true,
      lastErr: "", validatedAt: this.now(), earlyCheckAt: null }
  }

  /**
   * Records a failed check against the connection it ran on: a definitive rejection withdraws checkout;
   * a transient failure keeps readiness and asks for an earlier check.
   */
  private async recordFailure(checked: Connection, err: ConnectionError, release: ReleaseConfig | null): Promise<void> {
    const latest = await this.deps.records.read<Connection>("connection")
    if (latest === null || latest.data.apiKey !== checked.apiKey || latest.data.endpointId !== checked.endpointId) return
    const delay = err.retryAfterSecs ?? release?.paymentRecoveryDelaySecs ?? null
    await this.deps.records.replace("connection", latest, {
      ...latest.data,
      lastErr: /^[a-z0-9_]{1,64}$/.test(err.code) ? err.code : "invalid_response",
      ready: err.retryable ? latest.data.ready : false,
      earlyCheckAt: err.retryable && delay !== null ? this.now() + delay : null,
    })
  }
}

function storeFields(store: StoreContext): Pick<Connection, "storeId" | "displayName" | "storeStatus" | "sourceKind"
  | "sourceCurrency" | "sourceDecimals" | "merchantDomain" | "paymentsReady" | "paymentAssets"> {
  return {
    storeId: store.storeId, displayName: store.displayName, storeStatus: store.status, sourceKind: store.sourceKind,
    sourceCurrency: store.sourceCurrency, sourceDecimals: store.sourceDecimals, merchantDomain: store.merchantDomain,
    paymentsReady: store.paymentsReady, paymentAssets: store.paymentAssets,
  }
}

function validateStore(store: StoreContext, currency: string): void {
  if (store.status !== "active") throw new ConnectionError("store_inactive")
  if (store.sourceKind !== "fiat") throw new ConnectionError("fiat_required")
  if (store.sourceCurrency !== currency) throw new ConnectionError("currency_mismatch")
}

/**
 * Verifies the active Secret, promoting a saved pending Secret that TLY Pay confirmed meanwhile, then
 * a remaining pending Secret.
 */
async function verifySecrets(api: PublicApiClient, endpointId: string, active: string,
  pending: string): Promise<[string, string]> {
  let result: { secretKind: string; status: string }
  try {
    result = await api.verifyEndpointSecret(endpointId, active)
  } catch (error) {
    if (!(error instanceof TlyApiError)) throw error
    if (error.code === "not_found") throw ConnectionError.fromApi(error, "webhook_endpoint_mismatch")
    if (error.code !== "webhook_secret_invalid" || pending === "") throw error
    result = await verifyKind(api, endpointId, pending, "active")
    active = pending
    pending = ""
  }
  checkKind(result, "active")
  if (pending !== "") await verifyKind(api, endpointId, pending, "pending")
  return [active, pending]
}

async function verifyKind(api: PublicApiClient, endpointId: string, secret: string,
  kind: string): Promise<{ secretKind: string; status: string }> {
  let result: { secretKind: string; status: string }
  try {
    result = await api.verifyEndpointSecret(endpointId, secret)
  } catch (error) {
    if (error instanceof TlyApiError) {
      throw ConnectionError.fromApi(error, error.code === "not_found" ? "webhook_endpoint_mismatch" : undefined)
    }
    throw error
  }
  checkKind(result, kind)
  return result
}

function checkKind(result: { secretKind: string; status: string }, kind: string): void {
  if (result.secretKind !== kind) throw new ConnectionError("invalid_webhook_binding")
  if (result.status !== "active") throw new ConnectionError("webhook_endpoint_inactive")
}

export function validateCredentials(credentials: ExchangedCredentials): void {
  if (!API_KEY.test(credentials.apiKey)) throw new ConnectionError("invalid_api_key")
  if (!WEBHOOK_ENDPOINT_ID.test(credentials.endpointId)) throw new ConnectionError("invalid_webhook_endpoint_id")
  if (!WEBHOOK_SECRET.test(credentials.webhookSecret)
    || credentials.pendingWebhookSecret !== "" && !WEBHOOK_SECRET.test(credentials.pendingWebhookSecret)) {
    throw new ConnectionError("invalid_webhook_secret")
  }
  if (credentials.pendingWebhookSecret !== "" && credentials.pendingWebhookSecret === credentials.webhookSecret) {
    throw new ConnectionError("duplicate_webhook_secret")
  }
}

export function toConnectionError(error: unknown): ConnectionError {
  if (error instanceof ConnectionError) return error
  if (error instanceof TlyApiError) return ConnectionError.fromApi(error)
  throw error
}
