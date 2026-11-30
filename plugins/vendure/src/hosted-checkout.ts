import { PAYMENT_ID, requireHttpsOrigin, requirePaymentId } from "./contracts"

/** Builds the current Hosted Checkout v1 destination without placing the ID in query/path. */
export function hostedCheckoutUrl(hostedOrigin: string, paymentId: string): string {
  const origin = requireHttpsOrigin(hostedOrigin, "Hosted Origin")
  const id = requirePaymentId(paymentId)
  return `${origin}/#payment_id=${encodeURIComponent(id)}`
}

export function isHostedCheckoutUrl(value: string, hostedOrigin: string, paymentId: string): boolean {
  if (typeof value !== "string") return false
  try {
    const parsed = new URL(value)
    return parsed.origin === requireHttpsOrigin(hostedOrigin, "Hosted Origin")
      && parsed.pathname === "/" && parsed.search === ""
      && parsed.hash === `#payment_id=${encodeURIComponent(requirePaymentId(paymentId))}`
      && PAYMENT_ID.test(decodeURIComponent(parsed.hash.slice("#payment_id=".length)))
  } catch { return false }
}
