import { useLingui } from "@lingui/react/macro"

/** Translatable copy of the extension, shared by the page, the banner and the Order block. */
export function useCopy() {
  const { t } = useLingui()
  const currency = t`Use the same fiat currency in your Vendure Channel and your TLY Pay store, then reconnect.`
  const invalid = t`TLY Pay returned an invalid response. The previous configuration was kept.`
  const results: Record<string, string> = {
    platform_store_inactive: t`Activate your store in TLY Pay, then reconnect.`,
    platform_currency_mismatch: currency,
    platform_webhook_mismatch: t`In TLY Pay, open Integrations > Webhooks and enable the payment notification endpoint for this website. Then reconnect TLY Pay.`,
    connection_unavailable: t`Connection is unavailable. Install the current TLY Pay plugin release.`,
    connection_unreadable: t`The saved connection cannot be read because the plugin secret key changed. Reconnect TLY Pay.`,
    connection_expired: t`This connection request expired. Click Connect TLY Pay to start again.`,
    connection_cancelled: t`The connection was cancelled. Your existing configuration was kept.`,
    saved: t`TLY Pay was connected and validated.`,
    disconnected: t`TLY Pay was disconnected. Connect an account to accept payments again.`,
    disconnect_unconfirmed: t`Confirm that you understand the consequences before disconnecting.`,
    checkout_mode_saved: t`Checkout mode saved.`,
    checkout_mode_invalid: t`Choose a valid checkout mode.`,
    checkout_icons_saved: t`Checkout appearance saved.`,
    checkout_icons_invalid: t`Choose checkout icons from the list.`,
    checkout_icons_synced: t`Checkout icons now match the coins your TLY Pay store accepts.`,
    site_saved: t`Site saved. Reconnect.`,
    site_invalid: t`Choose Standard or Test.`,
    payment_method_created: t`The Crypto payment method was added to this Channel.`,
    payment_method_exists: t`This Channel already has a TLY Pay payment method.`,
    payment_method_invalid: t`Enter a name for the payment method.`,
    reconcile_scheduled: t`Reconciliation requested. The order updates when the latest payment status is received.`,
    reconcile_unavailable: t`This order has no TLY Pay payment to reconcile yet.`,
    reconcile_failed: t`Reconciliation could not be scheduled. Try again in a few minutes.`,
    api_key_required: t`Authorize the connection again to obtain valid payment credentials.`,
    invalid_api_key: t`The payment credential is invalid. Authorize the connection again.`,
    unauthorized: t`Payment credentials were rejected. Reconnect TLY Pay to authorize this store again.`,
    forbidden: t`Payment permissions are missing. Reconnect TLY Pay and approve the requested permissions.`,
    store_inactive: t`Your store is inactive in TLY Pay. Activate it in your account, then reload this page.`,
    fiat_required: currency,
    currency_mismatch: currency,
    store_identity_mismatch: t`This authorization belongs to a different TLY Pay store than the one connected to this website. Disconnect TLY Pay before connecting a different store. The previous configuration was kept.`,
    invalid_webhook_endpoint_id: invalid,
    webhook_endpoint_mismatch: t`The payment notification endpoint for this website was not found in TLY Pay. Reconnect TLY Pay to restore it.`,
    webhook_secret_invalid: t`Payment notification credentials have changed. Reconnect TLY Pay to synchronize them.`,
    duplicate_webhook_secret: invalid,
    webhook_endpoint_inactive: t`Payment notifications are disabled in TLY Pay. Enable them in your account, then reload this page.`,
    webhook_url_changed: t`The public URL of this Vendure server changed since it was connected. Reconnect TLY Pay.`,
    invalid_webhook_binding: invalid,
    https_required: t`TLY Pay must reach your Vendure server over public HTTPS to send payment notifications, so local or IP addresses such as http://127.0.0.1 cannot be connected. Set the plugin publicUrl to the public https:// URL of this server, then connect again.`,
    invalid_webhook_secret: invalid,
    invalid_store_context: invalid,
    invalid_webhook_response: invalid,
    invalid_response: invalid,
    persistence_failed: t`Vendure could not save the configuration. Try again; the previous configuration was kept.`,
  }
  return {
    result(code: string, apiHost: string): string {
      if (code === "upstream_unavailable") {
        return t`Your Vendure server could not reach TLY Pay at ${apiHost}. Check that the hosting firewall allows outbound HTTPS and that the server certificates are current, then try again. The previous configuration was kept.`
      }
      return results[code]
        ?? t`TLY Pay could not validate the connection. Reload this page to check again. If the problem continues, reconnect TLY Pay.`
    },
    pill(state: string): string {
      switch (state) {
        case "ok": return t`Connected`
        case "pending": return t`Wallet setup needed`
        case "warn": return t`Needs attention`
        default: return t`Not connected`
      }
    },
    status(key: string): string {
      const labels: Record<string, string> = {
        open: t`Open`, paid: t`Paid`, partially_paid: t`Partially paid`, overpaid: t`Overpaid`,
        review_required: t`Review required`, expired: t`Expired`, cancelled: t`Cancelled`, creating: t`Creating`,
        creation_failed: t`Creation failed`,
      }
      return labels[key] ?? key
    },
    filter(key: string): string {
      const labels: Record<string, string> = {
        all: t`All`, open: t`Open`, paid: t`Paid`, attention: t`Needs attention`, closed: t`Closed`, creating: t`Creating`,
      }
      return labels[key] ?? key
    },
    mode(mode: string): string {
      return mode === "embedded" ? t`Embedded` : t`Hosted`
    },
    walletSetup: t`Your store is connected. Finish the wallet setup in TLY Pay to start accepting payments; TLY Pay is not offered at checkout until then.`,
    unverified: t`TLY Pay could not be verified just now; checkout stays available and the next check runs automatically.`,
  }
}
