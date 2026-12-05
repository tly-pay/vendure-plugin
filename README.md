# TLY Pay for Vendure

TLY Pay is a Vendure plugin for crypto payments in Vendure 3.8. Your store accepts stablecoin payments
in USDT, USDC and DAI, and coins such as BTC, LTC and ETH, on nine networks. Each payment goes
straight to your own wallet: TLY Pay is non-custodial and does not hold your funds. Screenshots,
requirements and the accepted coins are on the
[Crypto payments for Vendure](https://tlypay.com/integrations/vendure/) page.

## Features

- A "TLY Pay crypto payment" payment method handler with an eligibility checker that offers the method
  only while your TLY Pay account and wallet are ready.
- The hosted TLY Pay payment page, or the TLY Pay payment window on your own storefront.
- Your Vendure order code as the order reference on the payment page and in TLY Pay.
- Orders are settled only after TLY Pay confirms the payment through a signed notification or the
  scheduled check.
- A TLY Pay page in the Vendure Dashboard: connect your account, follow every TLY Pay order with its
  status, amount and payment ID, and see partial payments, overpayments and payments that need review.
- Checkout appearance: coin icons and an optional line naming the coins beside your payment method's
  name.
- Shop API fields and a small browser helper for headless storefronts.

## What customers and merchants see

**Checkout:** the customer chooses Crypto payment, shown with the coin icons you select.

![Vendure storefront payment step with the Crypto payment option and USDT, USDC, DAI, ETH, BNB, POL and TRX icons](https://cdn.tlypay.com/assets/plugins/vendure/checkout-payment-step.png)

**Payment window:** the customer pays in the TLY Pay window on your storefront, with your order code
as the order reference.

![TLY Pay crypto payment window over the Vendure storefront with the USDT amount and the Vendure order code](https://cdn.tlypay.com/assets/plugins/vendure/payment-window-v2.png)

**Connection and settings:** you connect your TLY Pay account by signing in and approving it in the
Vendure Dashboard, then choose the checkout mode and appearance.

![TLY Pay settings in the Vendure Dashboard with the connected TLY Pay store and the checkout options](https://cdn.tlypay.com/assets/plugins/vendure/dashboard-settings-v2.png)

**Orders:** the Vendure Dashboard lists every TLY Pay order with its payment status.

![TLY Pay order list in the Vendure Dashboard with paid, open and needs-attention crypto payments](https://cdn.tlypay.com/assets/plugins/vendure/dashboard-orders.png)

## Requirements

- Vendure 3.8 (`>=3.8.0 <3.9.0`) with the React Dashboard (`@vendure/dashboard`), and Node.js
  20.19.0 or later.
- A scheduler that runs Vendure scheduled tasks (for example `DefaultSchedulerPlugin`) and a job queue
  worker (for example `DefaultJobQueuePlugin`).
- A TLY Pay account with a store and a verified wallet.
- A Vendure server on a public HTTPS address (port 443): TLY Pay sends payment notifications to it and
  returns to it after you approve the connection.
- The same currency in the Channel's default currency and your TLY Pay store.

## Install

In your Vendure project:

```sh
npm install @tly-pay/vendure-plugin
```

Add the plugin to `vendure-config.ts`:

```ts
import { TlyPayPlugin } from "@tly-pay/vendure-plugin"

export const config: VendureConfig = {
  // ...
  plugins: [
    // ...
    TlyPayPlugin.init({
      // Public HTTPS URL under which this server's REST routes are reachable.
      publicUrl: process.env.TLY_PAY_PUBLIC_URL!,
      // At least 32 characters; keep it out of your repository.
      secretKey: process.env.TLY_PAY_SECRET_KEY!,
    }),
  ],
}
```

Options:

- `publicUrl`: the public HTTPS URL of your Vendure server, for example `https://shop.example.com`.
  The plugin answers under it at `/tly-pay/webhook` (payment notifications), `/tly-pay/connect/return`
  (the return after you approve the connection) and `/tly-pay/coins/<coin>.svg` (checkout icons).
- `secretKey`: a random value of at least 32 characters. It encrypts the saved TLY Pay credentials;
  keep it the same on every server and back it up with your database. Changing it makes the saved
  connection unreadable, and you connect again.

Generate the key once:

```sh
openssl rand -base64 32
```

The plugin adds three tables (`tlypay_vd_record`, `tlypay_vd_payment_intent`, `tlypay_vd_event`).
Generate and run a migration as you do for any plugin, for example with `npx vendure migrate`, then
rebuild the Dashboard so it includes the TLY Pay pages.

## Connect your TLY Pay account

1. Open the Vendure Dashboard on the public HTTPS address of your server, then **Sales > TLY Pay >
   Settings**.
2. Click **Connect TLY Pay**, sign in to TLY Pay in the window that opens and approve your store.
3. Under **Payment method**, click **Add Crypto payment method**. It creates the Channel's payment
   method with the TLY Pay handler and checker; its name is the title customers see.
4. The page shows **Connected** once your store and wallet are ready. Choose the checkout mode (hosted
   payment page, the default, or embedded payment window) and the checkout appearance (coin icons and
   an optional line naming the coins).

## Storefront

Vendure storefronts are headless. The plugin adds to the Shop API:

```graphql
query {
  tlyPayCheckout {
    available checkoutMode widgetScriptUrl widgetActionTimeoutSecs paidStatuses
    title coinNames icons { mark label iconUrl }
  }
}

mutation {
  createTlyPayPayment(returnUrl: "https://shop.example.com/checkout/confirmation/ABC123") {
    paymentId checkoutMode hostedUrl returnUrl widgetScriptUrl widgetActionTimeoutSecs paidStatuses
  }
}
```

- `tlyPayCheckout` describes the payment method row: `title` (the payment method's name, plain text),
  `icons` in display order and `coinNames` (`null` while you do not show it).
- `createTlyPayPayment` needs the active Order in `ArrangingPayment`. It creates the TLY Pay payment
  for the Order, or returns the existing one, and its session. Do not call `addPaymentToOrder` with the
  TLY Pay method: the plugin adds the settled payment itself when TLY Pay confirms it.
- Errors are `UserInputError`s with a stable code: `no_active_order`, `order_state_invalid`,
  `checkout_unavailable`, `currency_mismatch`, `return_url_invalid`, `payment_rejected`,
  `payment_pending` (retry later) and `connection_unavailable`.

The browser helper opens the session in its checkout mode. It has no dependencies; a storefront
installs the package without any Vendure server package.

```ts
import { createTlyPayCheckout } from "@tly-pay/vendure-plugin/storefront"

// Checkout page: show the row and preload the payment window.
const { available, checkoutMode, widgetScriptUrl, widgetActionTimeoutSecs } = checkout
const tlyPay = createTlyPayCheckout({ scriptUrl: widgetScriptUrl, timeoutSecs: widgetActionTimeoutSecs })
if (available && checkoutMode === "embedded") void tlyPay.preload()

// Place order: move the Order to ArrangingPayment, then start the payment.
const session = await createTlyPayPayment({ returnUrl: confirmationUrl(order.code) })
const outcome = await tlyPay.open(session)
```

`outcome` is one of:

- `hosted`: the page is leaving for the hosted payment page.
- `paid`: the window closed after payment; the page is going to `returnUrl`.
- `closed`: the window closed without payment; keep the checkout usable. Calling
  `createTlyPayPayment` again returns the same payment.

`returnUrl` is the HTTPS page of your storefront where the customer returns after paying: the payment
window goes there in embedded mode, where it is required, and the hosted payment page shows a button
back to it once the payment is complete. Show the title as text, then the icons, then the coin names
when they are not `null`. An order is paid only when TLY Pay confirms it, not when the customer closes
the window.

## Translations

The default title "Crypto payment" and the coin names line are English. Translate them with Vendure's
`I18nService`:

```ts
i18nService.addTranslation("es", { tlyPay: {
  title: "Pago con cripto",
  coinNames: "Paga con {list}.",
  coinNamesGeneric: "Paga con criptoactivos compatibles mediante TLY Pay Checkout.",
  listLocale: "es",
} })
```

## Notes

- Refunds are not available through TLY Pay.
- Check partial payments, overpayments and payments that need review in the Dashboard before you
  fulfil the order.

## Support

Write to support@tlypay.com and include the payment ID shown in the Dashboard. Plans, security and the
TLY Pay app are on [tlypay.com](https://tlypay.com/).

## License

MIT

## Source layout

This repository publishes the source of the npm package [`@tly-pay/vendure-plugin`](https://www.npmjs.com/package/@tly-pay/vendure-plugin).

- `plugins/vendure/src`: the Vendure server plugin (payment method handler, Shop and Admin API
  extensions, Webhook route, entities and scheduled tasks).
- `plugins/vendure/dashboard`: the React Dashboard extension, compiled by the host's Dashboard build.
- `plugins/vendure/tests`: unit tests and an end-to-end suite that runs the built plugin in a Vendure
  server (`@vendure/testing`, sql.js) with the TLY Pay API faked.
- `release/test-site.json`: the Origins of the shared TLY Pay test site, which the package offers under
  Settings > Advanced.

Development (Node.js 20.19 or later):

```sh
cd plugins/vendure
npm ci --ignore-scripts
npm test
npm run lint
```

Questions and support: connect@tlypay.com.
