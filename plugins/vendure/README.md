# TLY Pay for Vendure

Crypto payments through TLY Pay for Vendure 3.8. The package is a Vendure plugin (`TlyPayPlugin`) with
the "TLY Pay" payment method handler, the account connection, Webhook processing and Order
settlement, a Vendure Dashboard extension and a storefront helper for headless storefronts.

Package `@tly-pay/vendure-plugin`, plugin class `TlyPayPlugin`, payment method handler code `tly-pay`,
eligibility checker code `tly-pay-ready`, Settings Store namespace `tlyPay`, database tables
`tlypay_vd_*`, MIT license.

## Requirements

- Vendure `>=3.8.0 <3.9.0` with the React Dashboard (`@vendure/dashboard`) for the admin extension
- A scheduler that runs Vendure `ScheduledTask`s (for example `DefaultSchedulerPlugin`) and a job
  queue worker (for example `DefaultJobQueuePlugin`)
- A public HTTPS URL of the Vendure server; TLY Pay cannot send notifications to local or IP addresses
- Node `>=20.19.0`

## Install

Install the npm package (`npm install @tly-pay/vendure-plugin`), add the plugin to your Vendure config and
generate a migration for the plugin tables (`tlypay_vd_record`, `tlypay_vd_payment_intent`, `tlypay_vd_event`):

```ts
import { TlyPayPlugin } from "@tly-pay/vendure-plugin"

export const config: VendureConfig = {
  // ...
  plugins: [
    TlyPayPlugin.init({
      // Public URL under which this server's REST routes are reachable.
      publicUrl: process.env.TLY_PAY_PUBLIC_URL!,
      // At least 32 characters, for example `openssl rand -base64 32`; keep it out of the repository.
      secretKey: process.env.TLY_PAY_SECRET_KEY!,
    }),
  ],
}
```

`publicUrl` and `secretKey` are the only site values. Everything that identifies TLY Pay (app, API and
Checkout Origins, timeouts and limits) is fixed by the package release; a package without valid
release constants keeps connecting and checkout unavailable ("Install the current TLY Pay plugin
release").

The plugin mounts exactly the routes registered for Vendure in the TLY Pay platform registry, under
`publicUrl`:

| Route | Purpose |
|---|---|
| `POST <publicUrl>/tly-pay/webhook` | Signed `payment.updated` notifications |
| `GET <publicUrl>/tly-pay/connect/return` | Connection callback; needs no session and forwards to the Dashboard |
| `GET <publicUrl>/tly-pay/coins/<mark>.svg` | Bundled coin icons shown beside the checkout title |

### Connection storage and its key

The API Key, the Webhook Endpoint and its Secrets are saved in `tlypay_vd_record` and encrypted with
AES-256-GCM; the pending authorization (PKCE verifier and exchanged credentials) is stored the same
way. The key is derived from `secretKey`. Changing `secretKey` makes the saved connection unreadable:
the Dashboard shows "Needs attention" and the store must be connected again. The installation
`client_ref`, the checkout mode, the checkout icons, the coin names switch and the TLY Pay site are kept
in the Settings Store (`tlyPay.clientRef`, `tlyPay.checkoutMode`, `tlyPay.checkoutIcons`,
`tlyPay.checkoutCoinNames`, `tlyPay.siteMode`, read-only through the Admin API). The saved connection
records the API Origin it was made for.

## Connect the account

Open **Sales > TLY Pay > Settings** (or **Connect TLY Pay** on the Insights banner). The button opens
the TLY Pay connection page (`<app>/connect/vendure`) in a popup; when the browser blocks it the same
flow runs in the current tab. Sign in, check the website and currency (the default currency of the
active Channel) and approve. TLY Pay returns to `/tly-pay/connect/return`, which forwards `state` and
`code` to the Dashboard page that started; the Administrator who started then completes the
connection there. The popup relays the result to the opening tab through `BroadcastChannel` and
`localStorage` (the app pages send `Cross-Origin-Opener-Policy`) and closes itself.

Authorization uses a one-time code with PKCE. The pending state is sealed server-side for the packaged
connection TTL (15 minutes in the release); starting again supersedes it. An approval that returns after
the TTL, or after the request was completed, cancelled or disconnected, closes the TLY Pay window and the
TLY Pay page says the request expired, next to **Connect TLY Pay**; when the steps ran in the current tab
and nothing is pending any more, the tab says the request expired. The code is exchanged at
`POST /v1/plugins/vendure/exchange` with the installed API Key for lost-response recovery. The
credentials are saved with the pending state before validation (`GET /v1/store`, Webhook Endpoint
Secrets) and the Secrets are saved before they are acknowledged at
`POST /v1/plugins/vendure/connection`. A temporary failure offers **Retry connection validation**
with the same authorization; a rejected authorization or binding (`platform_*`, `unauthorized`,
`forbidden`, `not_found`) ends it. Results use the same codes and copy as the WooCommerce plugin,
including `https_required`, `upstream_unavailable` and `platform_store_inactive`,
`platform_currency_mismatch`, `platform_webhook_mismatch`.

**Disconnect** (Settings > Advanced, with confirmation) deletes the saved connection and any pending
authorization.
Payment records, Events and `client_ref` are kept; notifications are answered with a retryable `503`
until a connection exists again.

## Connection checks, readiness and resilience

The scheduled task `tly-pay-connection-check` rechecks the connection hourly; the Settings tab rechecks
when it opens. `GET /v1/store` provides `payments_ready` and `payment_assets`:

- Connected with a verified wallet: **Connected**; the payment method is eligible.
- `payments_ready: false`: **Wallet setup needed** (not an error); the method is not eligible and the
  Dashboard points to TLY Pay. The next check restores it without reconnecting.
- A definitive rejection (credentials, Store inactive, currency, Endpoint binding): **Needs attention**;
  the method is not eligible until a later check succeeds.
- A transient failure (429, 5xx, timeout, network): the stored readiness is kept, the code is shown
  as "could not be verified just now; checkout stays available", and the task `tly-pay-recovery`
  (every minute) runs an earlier check after the announced `Retry-After`, or after the packaged
  payment recovery delay without one.

## Payment method and checkout

**Settings > Payment method > Add Crypto payment method** creates the Channel's payment method with
the handler "TLY Pay crypto payment" and the eligibility checker "TLY Pay connection and wallet are
ready", named "Crypto payment" in the Administrator's language. That name is the checkout title (see
Checkout appearance below). The checker makes the method eligible only while the connection is ready,
the wallet is set up and the Order uses the Store currency; the one exception is the plugin's own
settlement of a verified paid Payment (see Store currency change below).
Shop API `addPaymentToOrder` with this method is refused: the storefront starts the payment with the
Shop API mutation below, and the plugin itself adds the Settled Vendure Payment once TLY Pay reports
the Payment as `paid`.

Shop API:

```graphql
query { tlyPayCheckout { available checkoutMode widgetScriptUrl widgetActionTimeoutSecs paidStatuses
  title coinNames icons { mark label iconUrl } } }

mutation { createTlyPayPayment(returnUrl: "https://shop.example.com/checkout/confirmation/ABC123") {
  paymentId checkoutMode hostedUrl returnUrl widgetScriptUrl widgetActionTimeoutSecs paidStatuses } }
```

`createTlyPayPayment` needs the active Order in `ArrangingPayment` and an enabled TLY Pay method in the
Channel. It creates or recovers the Order's Payment and returns its session. Errors are
`UserInputError`s with a stable code: `no_active_order`, `order_state_invalid`, `checkout_unavailable`,
`currency_mismatch`, `return_url_invalid`, `payment_rejected`, `payment_pending` (retry later),
`connection_unavailable`.

`order_ref` is the Vendure Order code, the number the customer sees; it is assigned when the Order is
created, before any Payment.

### Checkout appearance

`tlyPayCheckout` carries the payment method row a storefront renders, as the merchant set it up under
**Settings > Checkout appearance**:

| Field | Type | Meaning |
|---|---|---|
| `title` | `String!` | The method title, plain text. Render it as text, never as HTML. |
| `coinNames` | `String` | The sentence under the title, or `null` while the merchant does not show it or the method is unavailable. For `null`, render no element. |
| `icons` | `[TlyPayCheckoutIcon!]!` | The coin icons beside the title, ready to render in this order; empty while the method is unavailable. Each has `mark`, `label` (the image's text alternative) and `iconUrl` (`<publicUrl>/tly-pay/coins/<file>.svg`). |

**Title.** Vendure already has a native, translatable title per payment method: the PaymentMethod
`name`, which `eligiblePaymentMethods` returns and the Dashboard lists, and which the merchant edits per
language under Settings > Payment methods. The plugin uses that name as the title source instead of a
second field, so a storefront that lists `eligiblePaymentMethods` and one that reads `tlyPayCheckout`
show the same title. `title` is the name of the Channel's TLY Pay method (the enabled one a Payment is
created with, else the first), in the request language with Vendure's own fallback to the Channel's
default language. Without a method, or with an empty name, it is "Crypto payment". The panel shows the
title and links to the payment method; the 40-character limit, the counter and **Use default** of the
plugins that own their title do not apply, because Vendure's own form and validation edit it.

**Icons.** The options are the fixed catalog `usdt` (USDT, also USDT0), `usdc`, `dai`, `eth`, `btc`,
`bnb`, `pol`, `trx`, `ltc`, in this order, held once in `CHECKOUT_ICON_CATALOG` (`src/service.ts`); a coin the
Store accepts outside the catalog is appended in Store order with its uppercase symbol and the bundled
`<mark>.svg` or the neutral coin. Each asset of the Store's `payment_assets` maps to a mark, its
lowercase symbol, except `USDT0` (Arbitrum One), which shares `usdt` with USDT, so Tether shows once.
Until the merchant saves a selection it is every coin the Store accepts; saving none shows no icons.
`icons` holds the selected coins in catalog order whether or not the Store accepts them; the method's
eligibility does not depend on the selection. Saving replaces the selection exactly.

**Coin names.** Off by default. On, `coinNames` is "Pay with <list>." naming exactly the coins whose
icons are shown (their labels in the same order, `USDT` covering USDT0, all of them); with no icon
selected it names the coins the Store accepts, and with none accepted it is "Pay with supported crypto
assets through TLY Pay Checkout.". The list is joined with `Intl.ListFormat` ("USDT and USDC", "USDT,
USDC, and DAI"). The default title and both sentences are English; each is looked up in Vendure's
message catalogs first, so a host translates them with `I18nService.addTranslation()`:

```ts
i18nService.addTranslation("es", { tlyPay: {
  title: "Pago con cripto",
  coinNames: "Paga con {list}.",
  coinNamesGeneric: "Paga con criptoactivos compatibles mediante TLY Pay Checkout.",
  listLocale: "es", // BCP 47 tag whose list format joins the coin names of this language
} })
```

**Sync with TLY Pay store** runs the connection check (`GET /v1/store` and the Webhook Secrets, the
same check as the hourly task), then saves the coins the Store accepts now as the selection. A failed
check keeps the selection and shows the check's code; Sync changes neither the title nor the coin names
switch.

**Preview exception.** The other TLY Pay plugins preview the row inside the site's own checkout theme
through an admin-only storefront page. Vendure is headless and this plugin has no storefront of its
own, so there is no theme to render: the panel draws the row in the Dashboard with a neutral default
look and labels it "Default storefront look". It follows the unsaved controls and persists nothing; it
shows what `tlyPayCheckout` returns after saving, in the Dashboard's language, not how a particular
storefront styles it. The row is plain markup, which is also its fallback.

### Checkout mode and the storefront helper

Vendure storefronts are headless, so **Hosted checkout page** is the default checkout mode. **Embedded
checkout** (Settings > Checkout) opens the TLY Pay Widget on the storefront's checkout page; it needs
the storefront helper below and an HTTPS `returnUrl` (any domain: the website registered on the TLY Pay
Store is optional and does not limit the storefront). In embedded mode
the creation body carries `checkout_origin` (the Origin of `returnUrl`) and `return_url`. In hosted mode
`returnUrl` is optional; a page that passes the same checks is sent as `return_url` without
`checkout_origin`, and the Hosted page shows a button back to it once the Payment is paid (it never
redirects by itself). A page those checks refuse (an `http://` development storefront, say) is left out
and the Payment is still created, only without the button. The mode of an intent is read from `checkout_origin` alone. An existing intent
keeps the mode and body it was created with (hosted intents of 1.0.1 and earlier carry no `return_url`);
only an Order without a reusable intent uses the current setting.

```ts
import { createTlyPayCheckout } from "@tly-pay/vendure-plugin/storefront"

// Checkout page entry: show the payment method row and preload the Widget.
const { available, checkoutMode, widgetScriptUrl, widgetActionTimeoutSecs, title, coinNames, icons } =
  await shopApi(TLY_PAY_CHECKOUT)
// Row: {title} as text, then icons as given, e.g. <img src={iconUrl} alt={label} width="24" height="24">,
// and, only when coinNames is not null, {coinNames} as text under the title.
const tlyPay = createTlyPayCheckout({ scriptUrl: widgetScriptUrl, timeoutSecs: widgetActionTimeoutSecs })
if (available && checkoutMode === "embedded") void tlyPay.preload()

// Place order: transition to ArrangingPayment, then start the payment. Vendure recalculates the Order on
// this transition and refuses it when the selected shipping method is no longer eligible: let the
// customer choose again, retry, and show the totals of the moved Order.
const session = await shopApi(CREATE_TLY_PAY_PAYMENT, { returnUrl: confirmationUrl(order.code) })
const outcome = await tlyPay.open(session)
// "hosted": the page is going to the Hosted Checkout URL; once paid, it shows a button back to returnUrl.
// "paid": the page is going to returnUrl.
// "closed": show "Payment window closed. Place the order again to continue paying." and keep the
//   checkout usable; calling the mutation again returns the same Payment.
```

`open()` sends a hosted session to the Hosted URL. For an embedded session it loads the Widget
(`<widget origin>/widget/crypto-pay.js`) and calls `open({ paymentId, onClose })`; when the Widget
cannot load or open within the packaged deadline, or an older Widget rejects `onClose`, the customer
continues on the Hosted URL of the same Payment. The loader adopts only a v1 `window.CryptoPay` from
its own attempt, fails closed on a foreign global and cleans up after a failed attempt. Browser
navigation never marks an Order paid; the confirmation page shows the Order as pending until the
Webhook has been processed.

## Webhook processing and settlement

`POST /tly-pay/webhook` verifies the exact raw body against the current and pending Secrets (`401` on
missing or malformed headers, a rejected signature or timestamp, which TLY Pay retries; `503` while no
connection is saved), decides ownership (below), stores a local Event in `tlypay_vd_event` and answers
`204`, then hands the Payment to the `tly-pay-sync` job. A verified body that is not valid JSON or not
a valid Event, and invalid Payment fields of a known Payment, answer a permanent `400`; storage or
creation recovery failures answer `503`. A signed event type this version does not know is answered
`204` and ignored. An Event ID received again with other content keeps the stored Event and is logged.

**Connection check.** When the account connection is established, TLY Pay sends one signed
`endpoint.ping` to this Webhook; the plugin never asks for one. After the same header, timestamp,
connection and signature checks, a check whose Event ID equals its header and that names the saved
Webhook Endpoint is answered `200` without storing an Event or queuing a job. The body is exactly
`{"event_id","platform":"vendure","plugin_version","platform_version","gateway_enabled"}`:

- `plugin_version`: the version in the plugin's `package.json`.
- `platform_version`: `VENDURE_VERSION` of the running `@vendure/core`.
- `gateway_enabled`: Vendure's native switch, true when at least one payment method with the "TLY Pay
  crypto payment" handler is enabled, in any Channel. It does not depend on the connection being
  ready.

`X-TLY-Webhook-Ack` carries `v1=` and the lowercase hex HMAC-SHA256 over
`<request timestamp>.<event id>.<exact body>`, keyed with the Secret (current or pending) that
verified the request; the controller writes the body bytes unchanged. A check naming another
Endpoint, or with another Event ID than its header, answers `400`.

The job reads `GET /v1/payments/{id}` with the saved connection, checks the Order code, `client_ref`
and exact source amount, stores the status only when its version is newer and, for `paid` and
`overpaid`, adds one Settled Vendure Payment (`transactionId` = Payment ID) through
`OrderService.addPaymentToOrder()` under a settlement claim. `partially_paid`, `overpaid`,
`review_required`, `expired` and `cancelled` add an Order history note; partially paid and review
Orders stay out of fulfillment. An Order whose total changed or that left `ArrangingPayment` is not
settled and is shown with the code in the Orders view. An Order back in `AddingItems` is moved to
`ArrangingPayment` first, which makes Vendure recalculate it; when Vendure refuses the transition
(`order_transition_refused`, logged with Vendure's reason) or the recalculated total no longer equals
the Payment (`amount_mismatch`), the settlement transaction is rolled back: no Vendure Payment is added
and the Order keeps its state and totals. The task `tly-pay-recovery` dispatches stored
Events that are still unprocessed after the packaged recovery delay.

**Order cancellation.** When Vendure moves an Order to `Cancelled` (`OrderStateTransitionEvent`), the
plugin cancels each of its TLY Pay Payments that is still `open` (`POST /v1/payments/{id}/cancel`), so
the customer can no longer pay a cancelled Order, as the WooCommerce and Medusa plugins do. A Payment
that already received funds or is closed, or that belongs to another TLY Store than the connected one,
is left as it is; a `409` (the Payment left `open` meanwhile) is not an error. Each cancelled Payment
is queued for the sync job; a failure is logged and leaves the Payment open for the merchant to cancel
in the TLY Pay app.

**Store currency change.** TLY Pay lets a Store change its pricing currency, at most once per 24
hours. The next connection check then reports `currency_mismatch`: the method is no longer eligible
and the Settings tab shows **Needs attention**, while the credentials stay saved. Payments created
before the change keep their currency and still settle: Webhook intake never reads the Store's current
currency, and the job compares the authoritative Payment with the currency and amount of the intent's
stored request, the intent's TLY Store with the connected one, and the Order's currency with the
intent. Vendure checks the method's eligibility again when the plugin adds the Settled Payment; the
checker accepts, in that admin context, an Order with a verified paid Payment of its total. Such an
Order can also still be continued: `createTlyPayPayment` with the same total returns its existing
Payment, checked against the intent's own Store, currency and amount. Only a new Payment needs the
connection to be ready for the Order's currency (`checkout_unavailable` otherwise). To take new
payments, change the Store back, or reconnect from a Channel whose default currency is the Store's new
currency.

## Webhook ownership

TLY Pay sends every Payment event of the Store to every active Webhook of the Store, including
Payments created by other plugins, other sites or the TLY Pay app. Each Payment created through this
plugin carries `client_ref`, a `vd_` value generated once per installation:

- An event with another installation's `client_ref` is answered with 204 and not stored.
- An event with this installation's `client_ref` is processed when its Payment is known. When the
  Payment is unknown, the `creating` intents of its `order_ref` are replayed; the one that returns
  this Payment is bound and the event is processed. A temporary replay failure is answered with 503
  so TLY Pay retries. Without a matching intent it is answered with 204 and logged.
- An event without `client_ref` is processed only when its Payment ID is known locally; otherwise it
  is answered with 204.

`client_ref` is kept in the Vendure Settings Store, independent of the connection, so reconnecting
keeps it. After you remove `TlyPayPlugin` from your configuration the field has no definition and
Vendure's `clean-orphaned-settings-store` task deletes the entry; adding the plugin again later
generates a new `client_ref`, and events of earlier Payments are then treated as another
installation's. A copy of the site or database shares the same `client_ref`; a copied site that should
stay separate must delete the `tlyPay.clientRef` entry before it creates Payments.

## Payment creation and recovery

Each attempt is stored as an intent in `tlypay_vd_payment_intent` before `POST /v1/payments`: Order code,
TLY Store ID, `client_ref`, a random Idempotency-Key and the exact request body. TLY Pay keeps the key
on the Payment without expiry, so sending the same key and body to the same Store again returns the
same Payment.

- A successful response binds the Payment to the intent. A timeout, network error, 401, 403, 408,
  425, 429 or 5xx leaves the intent `creating` with its key. Other 4xx responses fail the intent.
- A checkout retry with the same Order and amount reuses the intent and its key. A changed amount, a
  failed intent or a Payment that expired or was cancelled starts a new attempt with a new key.
- Recovery replays the stored request with the same key: from the Webhook route for an unknown
  Payment of this installation, and from `tly-pay-recovery` for intents older than the recovery delay.
  An intent created for another TLY Store than the one now connected is marked failed with
  `store_changed` and never replayed.

## Dashboard

The extension (`dashboard/`, compiled by the host's Dashboard build) adds:

- **Sales > TLY Pay**: branded header with the connection status pill (Connected, Wallet setup needed,
  Needs attention, Not connected) and, until the store is connected, **Connect TLY Pay** (it starts the
  connection), afterwards **Open TLY Pay account**.
  - **Orders** (default): one row per Order, newest first, 20 per page, filters All, Open, Paid, Needs
    attention, Closed, Creating with counts (an empty list only explains, "No TLY Pay payments yet" or "No
    payments match this filter."; connecting is the header's action, so the page has one Connect button); order code (linked to the Vendure Order), status, amount,
    checkout mode, Payment ID linked to `<app>/payments/detail?resource=payments&ref=<payment_id>`, and
    last update. The list reads only local tables. **Details** shows the local facts, the live status
    read once from `GET /v1/payments/{id}`, the notifications received and **Reconcile** when the live
    version differs from the applied one.
  - **Settings**: connection panel, payment method panel, checkout mode cards, the **Checkout
    appearance** panel and, last, the collapsed
    **Advanced** panel: the TLY Pay site (**Standard**, the default TLY Pay site, or **Test**, the
    shared test site; "Do not change this unless you maintain the site.") and, while connected, the
    disconnect section. Saving the site keeps the saved connection and asks to reconnect. A
    connection saved for the other site is kept but not used: the store shows Not connected until it
    connects again, which replaces it, and switching back restores it. Every API request, the
    connection page, account and Payment links, the Widget script and the Hosted URL use the Origins
    of the site in effect.
  - **Checkout appearance**, from top to bottom: the preview stage ("Preview" / "Default storefront
    look") with the payment method row; one tile per coin (a real checkbox) in the groups "Accepted
    by your TLY Pay store" and "Not enabled in your store yet" (an empty group is not shown); one note
    at most, either naming the selected coins the Store does not accept with **Enable in TLY Pay**
    (the TLY Pay account), or "No icons selected. Checkout shows the title without coin icons."; the
    collapsed **Customize text** section, whose summary shows the title and whether coin names are
    shown, with the title (the payment method's name, linked to **Edit in Payment methods**) and the
    switch **Show coin names under the title** with the sentence it adds; then **Save changes**
    (enabled only while the controls differ from the saved state, with "Unsaved changes" beside it)
    and the quiet **Sync with TLY Pay store**. Without a connection or accepted coins the panel shows
    "Connect TLY Pay to choose checkout icons." instead. The preview, the note and the summary follow
    the controls before anything is saved.
- **Insights**: the branded onboarding banner with **Connect TLY Pay** until connected, then a notice
  while the wallet setup is missing, the latest check failed transiently or the connection needs
  attention.
- **Order detail**: a TLY Pay block linking to the Order's payment.

Copy uses Lingui macros like the Dashboard itself; translations go into `dashboard/i18n/<locale>.po`.
A production Dashboard build strips the source text from the macros and looks each message up by its
id in the catalogs it compiles, so `dashboard/i18n/en.po` (the English source catalog, shipped in the
package) must hold every message, otherwise the Dashboard shows hash ids such as "dXfH+L";
`tests/dashboard-catalog.test.ts` fails for a message without an entry. After changing Dashboard copy,
regenerate it with `lingui extract` of Lingui 5.9.5 (the version @vendure/dashboard 3.8.2 uses; the
plugin has no Lingui dependency of its own, so run the CLI of a Vendure 3.8 project such as the test
site server in `deploy/vendure/backend`) and this configuration: `sourceLocale` and `locales` `en`,
`format: formatter({ origins: false })` from `@lingui/format-po`, `orderBy: "message"`, one catalog
with `path` `<plugin>/dashboard/i18n/{locale}` and `include` `<plugin>/dashboard`.
The message `en` with the context `list format locale` is the BCP 47 tag that joins coin lists in the
panel; a catalog translates it to its own tag together with "Pay with {list}.".
Permissions: status and the appearance preview data `ReadSettings`; connect, disconnect, recheck,
checkout mode, checkout appearance, Sync and site `UpdateSettings`;
Orders `ReadOrder`; Reconcile `UpdateOrder`; adding the payment method `CreatePaymentMethod`.
Administrators of the default Channel see every Channel's payments, others only their Channel's.

## Release package

The source contains no environment host names; the test site comes from the fixed
`release/test-site.json` at the repository root. `npm run package` builds the package, writes the
release constants from the packaging environment and the three test site Origins of that file
(`testApiOrigin`, `testConsoleOrigin`, `testWidgetOrigin`) into `dist/release-config.json` of the
staged package and packs `../../dist/vendure/<version>/tly-pay-vendure-plugin-<version>.tgz`, the npm
package, with its SHA-256. A
missing or invalid value, in the environment or in `release/test-site.json`, fails packaging; the
runtime validates the same rule and fails closed.
Running `npm pack` or `npm publish` in the source directory is rejected because the source tree never
contains the constants.

1.0.0 was published on npm as `@tly-pay/vendure-plugin` on 2026-11-29 (organization `tly-pay`, maintainer
`tly-tech`, npm shasum `e545ee58197ebe0746aff25d5f09dd2140a7d1da`): the archive the test site had run, published by
the maintainer from their own terminal because the account's second factor is a web confirmation.
1.0.1 (2026-11-30, npm shasum `69851319a60fd0e901d297a6108820c763552faf`) adds the API documentation and the
repository link; its code equals 1.0.0. 1.0.2 (2026-12-01, npm shasum `4941db7b05a8ff5da0bbc29b4ae8abf984be0634`) adds
the Hosted page's button back to the storefront's `returnUrl`. 1.0.3 (2026-12-03, npm shasum
`19211b8d896d8d502b279b8143bede03251dddaf`, public source commit `afac57c`) closes the connect window on a late approval
and allows 900 seconds for a connection. The public source is https://github.com/tly-pay/vendure-plugin: after each
release, `node tools/github-mirror.mjs <checkout>` writes the tree into a checkout of that repository, committed as
"Release <version>" by TLY Pay <connect@tlypay.com> and pushed with the `tlypay` account key.

| Variable | Meaning | Range | Production value |
|---|---|---|---|
| `TLY_PAY_CONSOLE_ORIGIN` | TLY Pay app: connection page, account and Payment links | HTTPS Origin | `https://app.tlypay.com` |
| `TLY_PAY_API_ORIGIN` | Public API of every server-side request | HTTPS Origin | `https://api.tlypay.com` |
| `TLY_PAY_WIDGET_ORIGIN` | Widget script and Hosted page | HTTPS Origin | `https://pay.tlypay.com` |
| `TLY_PAY_CONNECTION_TTL_SECS` | Lifetime of a pending authorization | 60-3600 | `900` |
| `TLY_PAY_PAYMENT_RECOVERY_DELAY_SECS` | Age of a `creating` intent or unprocessed Event before recovery; early check fallback; settlement claim | 30-86400 | `120` |
| `TLY_PAY_WIDGET_ACTION_TIMEOUT_SECS` | Deadline to load and open the Widget before the Hosted fallback | 5-120 | `15` |
| `TLY_PAY_API_TIMEOUT_SECS` | Public API request timeout | 1-120 | `15` |
| `TLY_PAY_API_MAX_RESPONSE_BYTES` | Public API response size limit | 1024-1048576 | `65536` |
| `TLY_PAY_WEBHOOK_TOLERANCE_SECS` | Signed timestamp tolerance | 1-3600 | `300` |
| `TLY_PAY_RECOVERY_BATCH_SIZE` | Intents and Events per recovery run | 1-100 | `50` |

The package contains `dist/` (compiled server code without source maps, typings and the ES module
storefront helper), `dashboard/` (TypeScript/TSX sources compiled by the host's Dashboard build),
`assets/` (TLY Pay mark and coin icons), `LICENSE`, `CHANGELOG.md` and `PACKAGE_README.md` as its
`README.md`, the merchant README of the npm page. This `README.md` is the maintainer note and is not
shipped; packaging fails unless the package's only README is `PACKAGE_README.md`, and when a shipped
file contains CJK characters or names an authoring tool. The Vendure peers are optional, so a
storefront that installs the package only for `@tly-pay/vendure-plugin/storefront` gets no server
packages; `typesVersions` maps that entry for the `node10` module resolution. The plugin declares
`compatibility: ">=3.8.0 <3.9.0"`, the same range as its peers, so Vendure refuses to bootstrap it on
another minor version. The plugin has no updater of its own.

## Local checks

```sh
npm ci --ignore-scripts
npm test
npm run lint
npm run build
npm run package:check
```

`npm test` builds `dist/` first. Remove `dist/` afterwards; it is ignored and never committed.

`tests/e2e.test.ts` runs the built plugin inside a real Vendure server from `@vendure/testing` (sql.js,
one product, guest checkout) with TLY Pay answered by the unit tests' fake on the `example.com` release
Origins: connecting through the consent page and the registry callback, adding the payment method,
creating a Payment for the active Order, settling it from a signed Webhook (and ignoring its replay),
cancelling an unpaid Payment with its Order and refusing a wrong signature. It writes
`dist/release-config.json` for the run and removes it again, together with its temporary database.

Dependencies are installed without their install scripts; the checks need none of them. `re2`, an
optional dependency of `@vendure/core` with a native build, is intentionally left unbuilt: Vendure then
evaluates `regex` list filters on SQLite with the built-in RegExp engine. If a check ever needs one of
the other packages with an install script (`bcrypt`, `esbuild`, `@apollo/protobufjs`), rebuild only that
package with `npm rebuild <name>`, never `re2`.

## Acceptance status

The plugin does not create a TLY Payment inside `PaymentMethodHandler.createPayment()`: Vendure calls
an external handler before committing its Payment transaction, which could leave an orphan external
Payment when the local write fails. The Payment is created from the Shop API mutation after the
creation intent is persisted.

The local evidence on Vendure 3.8.2 is the unit suite, the end-to-end suite (`tests/e2e.test.ts`, a
real Vendure server on sql.js with only the TLY Pay API faked), the type check and the build. On
2026-11-28 the packaged archive of 1.0.0 passed acceptance in a Vendure 3.8.2 application with
PostgreSQL, the React Dashboard and the Next.js storefront against the TLY Pay test site: connecting from
the Dashboard, Hosted and embedded checkout, Pay now on an open Payment, underpayment, overpayment,
expiry, cancelling an Order, and settlement from the Webhook.
