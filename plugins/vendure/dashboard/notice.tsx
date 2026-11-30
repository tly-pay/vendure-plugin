import { Alert, AlertDescription } from "@vendure/dashboard"
import { resultTone } from "./logic"
import { useCopy } from "./messages"

/** Result notice of a connection, settings or reconcile action. */
export function ResultNotice({ result, apiHost }: { result: string; apiHost: string }) {
  const copy = useCopy()
  if (result === "") return null
  const tone = resultTone(result)
  return (
    <Alert variant={tone === "error" ? "destructive" : "default"} role={tone === "error" ? "alert" : "status"}>
      <AlertDescription>{copy.result(result, apiHost)}</AlertDescription>
    </Alert>
  )
}
