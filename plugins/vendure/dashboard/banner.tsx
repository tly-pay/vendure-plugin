import { Trans } from "@lingui/react/macro"
import { Alert, AlertDescription, Button, useNavigate } from "@vendure/dashboard"
import { useEffect, useState } from "react"
import markUrl from "../assets/tly-pay-mark.svg"
import { readStatus, Status } from "./api"
import { RelayedResult } from "./logic"
import { useCopy } from "./messages"
import { PAGE_PATH, useConnect } from "./use-connect"

/**
 * Dashboard home banner: the branded onboarding with Connect TLY Pay until the shop is connected,
 * then a notice only while the wallet setup is missing, the latest check failed transiently or the
 * connection needs attention.
 */
export function TlyPayBanner() {
  const copy = useCopy()
  const navigate = useNavigate()
  const [status, setStatus] = useState<Status | null>(null)
  const openSettings = (result = "") => void navigate({ to: PAGE_PATH, search: result === ""
    ? { tab: "settings" } : { tab: "settings", tly_result: result } } as never)
  const connect = useConnect((message: RelayedResult) => openSettings(message.result))

  useEffect(() => {
    readStatus().then(setStatus, () => setStatus(null))
  }, [])

  if (status === null || status.state === "ok" && !status.unverified) return null
  if (status.state === "pending" || status.unverified) {
    return (
      <Alert>
        <AlertDescription>
          {status.state === "pending" ? copy.walletSetup : copy.unverified}{" "}
          {status.state === "pending" && status.consoleOrigin !== "" && (
            <a className="underline" href={status.consoleOrigin} target="_blank" rel="noopener noreferrer"><Trans>Open TLY Pay</Trans></a>
          )}
        </AlertDescription>
      </Alert>
    )
  }
  if (status.state === "warn") {
    return (
      <Alert variant="destructive">
        <AlertDescription className="flex flex-wrap items-center gap-3">
          <Trans>TLY Pay is currently unavailable at checkout. Open TLY Pay settings to see why.</Trans>
          <Button size="sm" variant="outline" onClick={() => openSettings()}><Trans>Open TLY Pay settings</Trans></Button>
        </AlertDescription>
      </Alert>
    )
  }
  return (
    <section className="flex flex-wrap items-center gap-4 rounded-lg border bg-card p-5">
      <span className="flex size-14 items-center justify-center rounded-md bg-muted">
        <img src={markUrl} alt="" width={52} height={25} />
      </span>
      <div className="flex min-w-64 flex-1 flex-col gap-1">
        <h2 className="text-base font-semibold"><Trans>Start accepting crypto payments with TLY Pay.</Trans></h2>
        <p className="text-sm text-muted-foreground">
          <Trans>Connect your TLY Pay account to finish setting up this store. Your payment credentials and Webhook are configured automatically after you authorize the connection.</Trans>
        </p>
        <div role="status" aria-live="polite" className="text-sm">
          {connect.phase === "waiting" && <Trans>Finish the connection in the TLY Pay window.</Trans>}
        </div>
      </div>
      <div className="flex items-center gap-3">
        <Button disabled={!status.releaseComplete} onClick={() => void connect.start()}>
          <Trans>Connect TLY Pay</Trans>
        </Button>
        <Button variant="ghost" onClick={() => openSettings()}><Trans>Setup guide</Trans></Button>
      </div>
    </section>
  )
}
