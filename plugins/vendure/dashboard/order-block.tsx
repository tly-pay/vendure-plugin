import { Trans } from "@lingui/react/macro"
import { Link } from "@vendure/dashboard"
import { useEffect, useState } from "react"
import { orderIntent } from "./api"
import { PAGE_PATH } from "./use-connect"

/** Side block of the Vendure Order detail page linking to the TLY Pay payment of the Order. */
export function TlyPayOrderBlock({ orderCode }: { orderCode: string | undefined }) {
  const [intent, setIntent] = useState<string | null | undefined>(undefined)
  useEffect(() => {
    if (orderCode === undefined) return
    orderIntent(orderCode).then(setIntent, () => setIntent(null))
  }, [orderCode])
  if (intent === undefined) return null
  if (intent === null) return <p className="text-sm text-muted-foreground"><Trans>No TLY Pay payment is linked to this order.</Trans></p>
  return (
    <Link className="text-sm underline" to={PAGE_PATH} search={{ payment: intent } as never}>
      <Trans>Show TLY Pay payment, live status and notifications</Trans>
    </Link>
  )
}
