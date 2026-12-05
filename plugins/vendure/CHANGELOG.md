# Changelog

## 1.0.4

- Long Payment IDs in the Orders table wrap instead of making the table scroll sideways on narrow screens.

## 1.0.3

- A connection approved after it was completed, cancelled or disconnected no longer leaves the TLY Pay
  window on a plain error page while the Dashboard keeps waiting: the window closes and the TLY Pay page
  says the request expired, next to Connect TLY Pay. The release allows 15 minutes for a connection
  instead of 5, enough to sign in to TLY Pay and free a connection slot first.

## 1.0.2

- In hosted mode, the TLY Pay payment page shows a button back to your store's order page (the
  `returnUrl` your storefront passes) once the payment is complete.

## 1.0.1

- Links the source repository, https://github.com/tly-pay/vendure-plugin.
- Documents the public API for the Vendure Hub documentation pages (plugin, options, services,
  entities, payment handler and storefront types); the plugin's own plumbing is marked internal.
  No change in behavior.

## 1.0.0

- Initial release, for Vendure 3.8 (`>=3.8.0 <3.9.0`) with the React Dashboard.
- Ships the English catalog of the Dashboard extension (`dashboard/i18n/en.po`), so a production Dashboard
  build shows its text instead of message ids.
- Cancelling an Order in Vendure cancels its TLY Pay Payment while it is still open, so a cancelled Order
  cannot be paid.
- Until the store is connected, the TLY Pay page header shows Connect TLY Pay instead of Open TLY Pay
  account; it is the page's only Connect button, and the empty Orders tab only explains.
- Embedded checkout accepts a return page on any HTTPS domain: the website registered on the TLY Pay
  Store is optional and no longer limits the storefront.
- The connection popup relays its result (connected or cancelled) to the Dashboard tab and closes, also
  after the TLY Pay app's opener policy cleared the window name; it used to open the Dashboard inside
  the popup instead.
- Installs from npm as `@tly-pay/vendure-plugin`. The Vendure server packages are optional peers, so a
  storefront can install the package for `@tly-pay/vendure-plugin/storefront` alone.
- Answers TLY Pay's signed connection check (`endpoint.ping`) with the plugin version, the Vendure
  version and whether a TLY Pay payment method is enabled, acknowledged with the verifying Secret;
  other unknown signed event types are acknowledged and ignored, and a verified body that is not a
  valid Event is answered `400`.
- Settles a paid Payment of an Order that went back to `AddingItems` only when Vendure moves the Order
  to `ArrangingPayment` at the paid amount. When Vendure refuses that transition
  (`order_transition_refused`) or its recalculation changes the total (`amount_mismatch`), no Vendure
  Payment is added and the Order keeps its state and totals.
- Continues an Order's existing Payment after the TLY Pay Store changed its pricing currency, checked
  against the Payment's own Store, currency and amount, and still settles it; only a new Payment needs
  the Store's current currency.
- Settings > Checkout appearance previews the payment method row and chooses its coin icons from the
  coins TLY Pay supports (USDT, USDC, DAI, ETH, BTC, BNB, POL, TRX, LTC and any other coin the Store
  accepts), grouped by whether the TLY Pay Store accepts them: every accepted coin until saved, saving
  none shows no icons, and a selected coin is shown whether or not the Store accepts it. USDT and USDT0
  share one Tether icon. "Show coin names under the title" (off by default) adds "Pay with <list>."
  for the coins shown, and "Sync with TLY Pay store" selects exactly the coins the Store accepts now.
  The title is the name of the Vendure payment method. The Shop API returns the row as
  `tlyPayCheckout.title`, `coinNames` (null while off) and `icons` (`mark`, `label`, `iconUrl`), in
  catalog order and without a "+N" remainder.
