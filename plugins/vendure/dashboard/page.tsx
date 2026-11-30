import { Trans, useLingui } from "@lingui/react/macro"
import {
  Alert, AlertDescription, Badge, Button, buttonVariants, FullWidthPageBlock, Page, PageLayout, PageTitle, Tabs, TabsList,
  TabsTrigger,
} from "@vendure/dashboard"
import { useCallback, useEffect, useState } from "react"
import markUrl from "../assets/tly-pay-mark.svg"
import { checkStatus, completeConnect, readStatus, retryConnect, Status } from "./api"
import { ConnectWindow, headerAction, relay, RelayedResult, returnParams } from "./logic"
import { useCopy } from "./messages"
import { ResultNotice } from "./notice"
import { OrdersTab } from "./orders"
import { SettingsTab } from "./settings"
import { useConnect } from "./use-connect"

type Tab = "orders" | "settings"

/** Badge variants of the Dashboard design system v2, whose `default` Badge is the neutral one. */
const PILL_TONE = { ok: "success", pending: "warning", warn: "destructive", off: "default" } as const

/**
 * The TLY Pay page: branded header with the connection status pill and the account link, the Orders
 * tab (default) and the Settings tab. It also completes the connection when TLY Pay returns here
 * through `/tly-pay/connect/return`, inside the popup or in this tab.
 */
export function TlyPayPage() {
  const { t } = useLingui()
  const copy = useCopy()
  const initial = new URLSearchParams(window.location.search)
  const [tab, setTab] = useState<Tab>(initial.get("tab") === "settings" ? "settings" : "orders")
  const [status, setStatus] = useState<Status | null>(null)
  const [result, setResult] = useState("")
  const [retry, setRetry] = useState("")
  const [busy, setBusy] = useState(false)
  const [loadErr, setLoadErr] = useState(false)

  const load = useCallback(async (recheck: boolean) => {
    try {
      setStatus(await (recheck ? checkStatus() : readStatus()))
      setLoadErr(false)
    } catch {
      setLoadErr(true)
    }
  }, [])

  const show = useCallback((message: RelayedResult) => {
    setTab("settings")
    setResult(message.result)
    setRetry(message.retry)
    void load(false)
  }, [load])

  const connect = useConnect(show)

  useEffect(() => {
    const params = returnParams(window.location.search)
    if (params === null) {
      void load(tab === "settings")
      return
    }
    window.history.replaceState(null, "", window.location.pathname + "?tab=settings")
    // `tly_popup` comes from the server's pending authorization. The window name is not checked: the TLY
    // Pay app's Cross-Origin-Opener-Policy clears it on the way, so a popup back here has no name.
    const inPopup = params.popup
    const finish = (message: RelayedResult) => {
      if (inPopup && !relay(window as unknown as ConnectWindow, message)) return
      show(message)
    }
    if ("result" in params) {
      finish({ result: params.result, retry: "" })
      return
    }
    setBusy(true)
    completeConnect(params.state, params.code)
      .then((done) => finish({ result: done.result, retry: done.retry ? params.state : "" }),
        () => finish({ result: "invalid_response", retry: params.state }))
      .finally(() => setBusy(false))
    // Runs once per page entry; later loads follow the tab.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const selectTab = (next: string) => {
    const value: Tab = next === "settings" ? "settings" : "orders"
    setTab(value)
    window.history.replaceState(null, "", window.location.pathname + (value === "settings" ? "?tab=settings" : ""))
    if (value === "settings") void load(true)
  }

  const retryNow = async () => {
    setBusy(true)
    try {
      const done = await retryConnect(retry)
      setResult(done.result)
      setRetry(done.retry ? retry : "")
      await load(false)
    } catch {
      setResult("invalid_response")
    } finally {
      setBusy(false)
    }
  }

  const state = status?.state ?? "off"
  const apiHost = status?.apiHost ?? ""
  return (
    <Page pageId="tly-pay">
      <PageTitle>TLY Pay</PageTitle>
      <PageLayout>
        <FullWidthPageBlock blockId="tly-pay-header">
          <header className="flex flex-wrap items-center justify-between gap-4 rounded-lg border bg-card p-5">
            <div className="flex items-center gap-4">
              <span className="flex size-14 items-center justify-center rounded-md bg-muted">
                <img src={markUrl} alt="" width={40} height={19} />
              </span>
              <div>
                <h2 className="text-lg font-semibold"><Trans>TLY Pay for Vendure</Trans></h2>
                <p className="text-sm text-muted-foreground">
                  <Trans>Accept crypto payments at checkout. Orders update automatically when a payment is confirmed.</Trans>
                </p>
              </div>
            </div>
            <div className="flex items-center gap-3">
              <Badge variant={PILL_TONE[state]} aria-live="polite">{copy.pill(state)}</Badge>
              {/* Until the store is connected the header starts the connection (as the WooCommerce
                  onboarding banner and the Medusa page do); once connected it opens the TLY Pay app. */}
              {headerAction(status) === "connect" ? (
                <Button disabled={busy || !status?.releaseComplete} onClick={() => void connect.start()}>
                  <Trans>Connect TLY Pay</Trans>
                </Button>
              ) : headerAction(status) === "account" && status !== null && (
                <a className={buttonVariants({ variant: "outline" })} href={status.consoleOrigin} target="_blank"
                  rel="noopener noreferrer"><Trans>Open TLY Pay account</Trans></a>
              )}
            </div>
          </header>
        </FullWidthPageBlock>
        <FullWidthPageBlock blockId="tly-pay-body">
          <div className="flex flex-col gap-4">
            <Tabs value={tab} onValueChange={(value: string) => selectTab(value)}>
              <TabsList aria-label={t`TLY Pay views`}>
                <TabsTrigger value="orders"><Trans>Orders</Trans></TabsTrigger>
                <TabsTrigger value="settings"><Trans>Settings</Trans></TabsTrigger>
              </TabsList>
            </Tabs>
            {loadErr && (
              <Alert variant="destructive"><AlertDescription>
                <Trans>The TLY Pay status could not be read. Reload this page to try again.</Trans>
              </AlertDescription></Alert>
            )}
            <ResultNotice result={result} apiHost={apiHost} />
            {tab === "settings" && retry !== "" && (
              <div><Button variant="outline" disabled={busy} onClick={() => void retryNow()}>
                <Trans>Retry connection validation</Trans>
              </Button></div>
            )}
            {tab === "settings" && status !== null && status.unverified && (
              <Alert><AlertDescription>{copy.unverified}</AlertDescription></Alert>
            )}
            {tab === "settings" && status !== null && !status.unverified && status.lastErr !== "" && status.lastErr !== result && (
              <ResultNotice result={status.lastErr} apiHost={apiHost} />
            )}
            {tab === "orders"
              ? <OrdersTab consoleOrigin={status?.consoleOrigin ?? ""} apiHost={apiHost} />
              : status !== null && (
                <SettingsTab status={status} busy={busy} phase={connect.phase}
                  onConnect={() => void connect.start()}
                  onResult={(next) => { setResult(next); setRetry(""); void load(false) }} />
              )}
          </div>
        </FullWidthPageBlock>
      </PageLayout>
    </Page>
  )
}
