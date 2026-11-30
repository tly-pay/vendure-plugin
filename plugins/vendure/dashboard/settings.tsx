import { Trans, useLingui } from "@lingui/react/macro"
import { Alert, AlertDescription, Button, Card, CardContent, CardDescription, CardHeader, CardTitle, Checkbox, Label,
  RadioGroup, RadioGroupItem } from "@vendure/dashboard"
import { useState } from "react"
import { createPaymentMethod, disconnect, saveCheckoutMode, saveSiteMode, Status } from "./api"
import { CheckoutAppearance } from "./appearance"
import { useCopy } from "./messages"

type Props = {
  status: Status
  busy: boolean
  phase: "idle" | "waiting"
  onConnect: () => void
  onResult: (result: string) => void
}

type Option = { value: string; label: string; description: string }

/** Selectable option cards of one setting, as used by the checkout mode and the site. */
function OptionCards({ name, label, value, options, onChange }: { name: string; label: string; value: string;
  options: Option[]; onChange: (value: string) => void }) {
  return (
    <RadioGroup value={value} onValueChange={(next: unknown) => onChange(String(next))} aria-label={label}
      className="grid gap-3 sm:grid-cols-2">
      {options.map((option) => (
        <Label key={option.value} htmlFor={`tly-pay-${name}-${option.value}`}
          className="flex cursor-pointer items-start gap-3 rounded-lg border p-4 has-[[data-checked]]:border-primary has-[[data-checked]]:bg-primary/5">
          <RadioGroupItem id={`tly-pay-${name}-${option.value}`} value={option.value} />
          <span className="flex flex-col gap-1">
            <span className="font-medium">{option.label}</span>
            <span className="text-sm font-normal text-muted-foreground">{option.description}</span>
          </span>
        </Label>
      ))}
    </RadioGroup>
  )
}

/**
 * Settings tab: connection, payment method, checkout mode and checkout appearance panels, then the
 * collapsed Advanced panel with the TLY Pay site and, while connected, the disconnect section.
 */
export function SettingsTab({ status, busy, phase, onConnect, onResult }: Props) {
  const { t } = useLingui()
  const copy = useCopy()
  const [mode, setMode] = useState(status.checkoutMode)
  const [site, setSite] = useState<string>(status.siteMode)
  const [confirmed, setConfirmed] = useState(false)
  const [working, setWorking] = useState(false)
  const ready = status.state === "ok" || status.state === "pending"
  const wallet = status.state === "pending"
  const attention = status.state === "warn"

  const run = async (action: () => Promise<{ result: string }>) => {
    setWorking(true)
    try {
      onResult((await action()).result)
    } catch {
      onResult("invalid_response")
    } finally {
      setWorking(false)
    }
  }

  const heading = wallet ? t`Finish the wallet setup in TLY Pay`
    : ready ? t`Your store is connected`
    : attention ? t`TLY Pay is unavailable at checkout`
    : t`Connect your TLY Pay account`
  const modes: Option[] = [
    { value: "hosted", label: t`Hosted checkout page`,
      description: t`Customers are sent to the TLY Pay payment page. Works with every storefront.` },
    { value: "embedded", label: t`Embedded checkout`,
      description: t`The payment window opens on your storefront's checkout page. Requires the TLY Pay storefront helper; the hosted page is used when the window cannot open.` },
  ]
  const sites: Option[] = [
    { value: "standard", label: t`Standard`, description: t`The default TLY Pay site.` },
    { value: "test", label: t`Test`, description: t`The shared test site.` },
  ]

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card id="tly-pay-setup-guide">
        <CardHeader>
          <CardTitle>{heading}</CardTitle>
          <CardDescription>
            {wallet ? <>{status.displayName} - {copy.walletSetup}</>
              : ready ? <>{status.displayName} - <Trans>Payment credentials are valid. Complete a payment and check that its order updates to verify notification delivery.</Trans></>
              : attention ? <Trans>Customers cannot choose TLY Pay until this is resolved. Follow the message above, then reload this page. If the problem continues, reconnect TLY Pay.</Trans>
              : <Trans>Authorize this store in TLY Pay. The plugin will securely receive and save the configuration for you.</Trans>}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3 text-sm">
          {wallet && (
            <p><Trans>This page checks again each time it opens; the plugin also rechecks automatically, so no reconnect is needed once the wallet is ready.</Trans>{" "}
              {status.consoleOrigin !== "" && <a className="underline" href={status.consoleOrigin} target="_blank" rel="noopener noreferrer"><Trans>Open TLY Pay</Trans></a>}</p>
          )}
          {!ready && (
            <>
              <ol className="list-decimal space-y-1 pl-5">
                <li><Trans>A TLY Pay window opens. Sign in to your account; if your browser blocks the window, the same steps continue in this tab.</Trans></li>
                <li><Trans>Check the store website and payment permissions, then approve the connection.</Trans></li>
                <li><Trans>This page updates automatically. The plugin validates your store and configures payment notifications.</Trans></li>
              </ol>
              <p><Trans>Your Vendure server needs a public HTTPS URL and the same currency as your TLY Pay store ({status.channelCurrency}).</Trans></p>
            </>
          )}
          <div role="status" aria-live="polite">
            {phase === "waiting" && <Alert><AlertDescription><Trans>Finish the connection in the TLY Pay window.</Trans></AlertDescription></Alert>}
          </div>
          <div>
            <Button variant={ready ? "outline" : "default"} disabled={busy || !status.releaseComplete} onClick={onConnect}>
              {status.connected ? <Trans>Reconnect TLY Pay</Trans> : <Trans>Connect TLY Pay</Trans>}
            </Button>
          </div>
        </CardContent>
      </Card>

      <Card id="tly-pay-payment-method">
        <CardHeader>
          <CardTitle><Trans>Payment method</Trans></CardTitle>
          <CardDescription><Trans>Customers see this payment method's name, "Crypto payment" unless you change it, with the coin icons you choose under Checkout appearance. The method is offered only while the connection and the wallet are ready and the order uses your TLY Pay currency.</Trans></CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3 text-sm">
          {status.paymentMethod === "ready" && <p><Trans>This Channel has an enabled TLY Pay payment method.</Trans></p>}
          {status.paymentMethod === "disabled" && <p><Trans>The TLY Pay payment method of this Channel is disabled. Enable it under Settings &gt; Payment methods.</Trans></p>}
          {status.paymentMethod === "no_checker" && <p><Trans>The TLY Pay payment method of this Channel has no "TLY Pay connection and wallet are ready" eligibility checker, so customers could choose it while TLY Pay is not ready. Select that checker under Settings &gt; Payment methods.</Trans></p>}
          {status.paymentMethod === "missing" && (
            <>
              <p><Trans>This Channel has no TLY Pay payment method yet.</Trans></p>
              <div><Button variant="outline" disabled={working} onClick={() => void run(() => createPaymentMethod(t`Crypto payment`))}>
                <Trans>Add Crypto payment method</Trans>
              </Button></div>
            </>
          )}
          {status.paymentAssets.length > 0 && (
            <p className="text-muted-foreground"><Trans>Accepted now:</Trans> {status.paymentAssets.map((asset) => asset.symbol).join(", ")}</p>
          )}
        </CardContent>
      </Card>

      <Card id="tly-pay-checkout">
        <CardHeader>
          <CardTitle><Trans>Checkout</Trans></CardTitle>
          <CardDescription><Trans>Choose where customers pay. The hosted page is also used when the payment window cannot open.</Trans></CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <OptionCards name="mode" label={t`Checkout mode`} value={mode} options={modes} onChange={setMode} />
          <div><Button variant="outline" disabled={working || mode === status.checkoutMode}
            onClick={() => void run(() => saveCheckoutMode(mode))}><Trans>Save</Trans></Button></div>
        </CardContent>
      </Card>

      <CheckoutAppearance status={status} working={working} run={run} />

      <Card id="tly-pay-advanced" className="gap-0 py-0 lg:col-span-2">
        <details className="group">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-4 p-6 [&::-webkit-details-marker]:hidden">
            <CardTitle><Trans>Advanced</Trans></CardTitle>
            <span aria-hidden="true"
              className="size-2 -translate-y-0.5 rotate-45 border-r-2 border-b-2 border-muted-foreground group-open:translate-y-0.5 group-open:rotate-[225deg]" />
          </summary>
          <CardContent className="flex flex-col gap-4 pb-6 text-sm">
            <p className="text-muted-foreground"><Trans>Do not change this unless you maintain the site.</Trans></p>
            <OptionCards name="site" label={t`Site`} value={site} options={sites} onChange={setSite} />
            <div><Button variant="outline" disabled={working || site === status.siteMode}
              onClick={() => void run(() => saveSiteMode(site))}><Trans>Save</Trans></Button></div>
            {status.connected && (
              <div id="tly-pay-disconnect" className="flex flex-col gap-3 border-t border-destructive/40 pt-4">
                <h3 className="font-semibold text-destructive"><Trans>Disconnect TLY Pay</Trans></h3>
                <p className="text-muted-foreground"><Trans>Removes the saved credentials and the account binding from this Vendure server so you can connect a different TLY Pay account. Existing orders are kept, but payments of the previous connection stop updating until the same account is connected again.</Trans></p>
                <Label className="flex items-center gap-2 font-normal">
                  <Checkbox checked={confirmed} onCheckedChange={(value: boolean) => setConfirmed(value === true)} />
                  <Trans>I understand that new payments stop until this store is connected again.</Trans>
                </Label>
                <div><Button variant="destructive" disabled={!confirmed || working}
                  onClick={() => void run(async () => { const done = await disconnect(); setConfirmed(false); return done })}>
                  <Trans>Disconnect</Trans>
                </Button></div>
              </div>
            )}
          </CardContent>
        </details>
      </Card>
    </div>
  )
}
