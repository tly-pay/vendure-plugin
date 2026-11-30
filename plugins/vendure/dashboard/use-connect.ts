import { useRouter } from "@vendure/dashboard"
import { useCallback, useEffect, useRef, useState } from "react"
import { startConnect } from "./api"
import { ConnectWindow, listen, navigate, openPopup, RelayedResult } from "./logic"

/** Path of the TLY Pay page inside the Dashboard. */
export const PAGE_PATH = "/tly-pay"

/**
 * Starts the account connection from a click: the popup opens synchronously, the consent URL follows
 * once the server kept the pending state; a blocked popup continues in this tab. `phase` is `waiting`
 * from the popup's navigation until its result is relayed. The popup's own state is hidden by the
 * Console's Cross-Origin-Opener-Policy, so a new start stays possible while waiting.
 */
export function useConnect(onResult: (message: RelayedResult) => void) {
  const router = useRouter()
  const [phase, setPhase] = useState<"idle" | "waiting">("idle")
  const handler = useRef(onResult)
  handler.current = onResult

  useEffect(() => listen(window as unknown as ConnectWindow, (message) => {
    setPhase("idle")
    handler.current(message)
  }), [])

  const start = useCallback(async () => {
    const win = window as unknown as ConnectWindow
    const popup = openPopup(win)
    const adminUrl = `${window.location.origin}${(router.basepath ?? "").replace(/\/+$/, "")}${PAGE_PATH}`
    let started: { url: string | null; result: string }
    try {
      started = await startConnect(adminUrl, popup !== null)
    } catch {
      started = { url: null, result: "invalid_response" }
    }
    if (started.url === null) {
      popup?.close()
      setPhase("idle")
      handler.current({ result: started.result, retry: "" })
      return
    }
    if (navigate(win, popup, started.url) === "popup") setPhase("waiting")
  }, [router])

  return { phase, start }
}
