import { readFileSync } from "node:fs"
import { join } from "node:path"
import { requireHttpsOrigin } from "./contracts"

/**
 * Public constants of one release, written into the package by tools/write-release-config.mjs: the
 * standard site from the packaging environment and the shared test site from the fixed
 * `release/test-site.json`. Consumers read the Origins of the site in effect through `siteRelease`.
 * @category Release
 */
export type ReleaseConfig = {
  /** TLY Pay app: consent page `/connect/vendure`, account and Payment links. */
  consoleOrigin: string
  /** Public API of every server-side request (`<origin>/v1/*`). */
  apiOrigin: string
  /** Checkout Origin: Widget script `<origin>/widget/crypto-pay.js` and Hosted page `<origin>/#payment_id=`. */
  widgetOrigin: string
  /** The shared test site of Settings > Advanced; `siteRelease` swaps them in for the `test` site. */
  testConsoleOrigin: string
  testApiOrigin: string
  testWidgetOrigin: string
  /** Lifetime of a pending connection authorization. */
  connectionTtlSecs: number
  /** Age of a `creating` intent before scheduled replay; fallback delay of an early connection check. */
  paymentRecoveryDelaySecs: number
  /** Deadline for loading and opening the Widget before the storefront falls back to Hosted Checkout. */
  widgetActionTimeoutSecs: number
  apiTimeoutSecs: number
  apiMaxResponseBytes: number
  webhookToleranceSecs: number
  /** Creation intents and stored Events handled per scheduled run. */
  recoveryBatchSize: number
}

export const RELEASE_CONFIG_FILE = "release-config.json"
export const WIDGET_SCRIPT_PATH = "/widget/crypto-pay.js"
const ORIGINS = ["consoleOrigin", "apiOrigin", "widgetOrigin", "testConsoleOrigin", "testApiOrigin",
  "testWidgetOrigin"] as const
const RANGES: Record<Exclude<keyof ReleaseConfig, typeof ORIGINS[number]>, [number, number]> = {
  connectionTtlSecs: [60, 3600],
  paymentRecoveryDelaySecs: [30, 86_400],
  widgetActionTimeoutSecs: [5, 120],
  apiTimeoutSecs: [1, 120],
  apiMaxResponseBytes: [1024, 1_048_576],
  webhookToleranceSecs: [1, 3600],
  recoveryBatchSize: [1, 100],
}

/** Key of each test site Origin in `release/test-site.json`, fixed in the repository. */
export const TEST_SITE_KEYS = {
  testConsoleOrigin: "console_origin",
  testApiOrigin: "api_origin",
  testWidgetOrigin: "widget_origin",
} as const

/** Packaging environment name of each other release constant, shared with the other TLY Pay plugins. */
export const RELEASE_ENV: Record<Exclude<keyof ReleaseConfig, keyof typeof TEST_SITE_KEYS>, string> = {
  consoleOrigin: "TLY_PAY_CONSOLE_ORIGIN",
  apiOrigin: "TLY_PAY_API_ORIGIN",
  widgetOrigin: "TLY_PAY_WIDGET_ORIGIN",
  connectionTtlSecs: "TLY_PAY_CONNECTION_TTL_SECS",
  paymentRecoveryDelaySecs: "TLY_PAY_PAYMENT_RECOVERY_DELAY_SECS",
  widgetActionTimeoutSecs: "TLY_PAY_WIDGET_ACTION_TIMEOUT_SECS",
  apiTimeoutSecs: "TLY_PAY_API_TIMEOUT_SECS",
  apiMaxResponseBytes: "TLY_PAY_API_MAX_RESPONSE_BYTES",
  webhookToleranceSecs: "TLY_PAY_WEBHOOK_TOLERANCE_SECS",
  recoveryBatchSize: "TLY_PAY_RECOVERY_BATCH_SIZE",
}

function validOrigin(value: unknown): boolean {
  try {
    return requireHttpsOrigin(value, "Origin") === value
  } catch {
    return false
  }
}

/**
 * Returns the first invalid key, or null. Packaging and runtime share this rule, so a package
 * can only carry values the runtime accepts.
 */
export function invalidReleaseKey(value: unknown): keyof ReleaseConfig | "shape" | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).sort().join() !== [...ORIGINS, ...Object.keys(RANGES)].sort().join()) {
    return "shape"
  }
  const config = value as Record<string, unknown>
  for (const key of ORIGINS) if (!validOrigin(config[key])) return key
  for (const [key, [min, max]] of Object.entries(RANGES) as [keyof typeof RANGES, [number, number]][]) {
    const number = config[key]
    if (typeof number !== "number" || !Number.isSafeInteger(number) || number < min || number > max) {
      return key
    }
  }
  return null
}

/** Reads the packaged release constants; a missing or invalid file yields null (fail closed). */
export function loadReleaseConfig(dir: string): ReleaseConfig | null {
  let value: unknown
  try { value = JSON.parse(readFileSync(join(dir, RELEASE_CONFIG_FILE), "utf8")) } catch { return null }
  return invalidReleaseKey(value) === null ? value as ReleaseConfig : null
}

/** The TLY Pay site of Settings > Advanced: the packaged standard site (default) or the shared test site. */
export const SITE_MODES = ["standard", "test"] as const
export type SiteMode = typeof SITE_MODES[number]

/** A stored site value; missing or unknown reads as `standard`. */
export function siteMode(value: unknown): SiteMode {
  return value === "test" ? "test" : "standard"
}

/** The release constants with the Origins of `mode` in effect. */
export function siteRelease(release: ReleaseConfig, mode: SiteMode): ReleaseConfig {
  return mode === "test"
    ? { ...release, consoleOrigin: release.testConsoleOrigin, apiOrigin: release.testApiOrigin,
      widgetOrigin: release.testWidgetOrigin }
    : release
}

export function widgetScriptUrl(release: ReleaseConfig): string {
  return release.widgetOrigin + WIDGET_SCRIPT_PATH
}

let cached: ReleaseConfig | null | undefined

/** The packaged release constants of this package, or null for an incomplete installation. */
export function releaseConfig(): ReleaseConfig | null {
  if (cached === undefined) cached = loadReleaseConfig(__dirname)
  return cached
}
