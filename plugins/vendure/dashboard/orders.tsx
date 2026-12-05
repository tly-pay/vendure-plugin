import { Trans, useLingui } from "@lingui/react/macro"
import {
  Alert, AlertDescription, Badge, Button, Card, CardContent, CardHeader, CardTitle, Link, Table, TableBody, TableCell,
  TableHead, TableHeader, TableRow, useLocalFormat,
} from "@vendure/dashboard"
import { ReactNode, useCallback, useEffect, useState } from "react"
import { listOrders, OrderCounts, OrderDetail, OrderRow, readOrder, reconcile } from "./api"
import { ORDER_FILTERS, PAGE_SIZE, paymentUrl, rowBadge, statusBadge } from "./logic"
import { useCopy } from "./messages"
import { ResultNotice } from "./notice"

/** Badge variants of the Dashboard design system v2, whose `default` Badge is the neutral one. */
const TONE = { ok: "success", pending: "warning", warn: "destructive", off: "outline", muted: "default" } as const

function StatusBadge({ badge }: { badge: { key: string; tone: keyof typeof TONE } }) {
  const copy = useCopy()
  return <Badge variant={TONE[badge.tone]}>{copy.status(badge.key)}</Badge>
}

function PaymentLink({ consoleOrigin, paymentId }: { consoleOrigin: string; paymentId: string | null }) {
  if (paymentId === null) return <span className="text-muted-foreground">-</span>
  const url = paymentUrl(consoleOrigin, paymentId)
  return url === "" ? <code>{paymentId}</code>
    : <a className="font-mono underline" href={url} target="_blank" rel="noopener noreferrer">{paymentId}</a>
}

function OrderLink({ row }: { row: OrderRow }) {
  return row.orderId === null ? <span>{row.orderCode}</span>
    : <Link className="underline" to={`/orders/${row.orderId}`}>{row.orderCode}</Link>
}

/**
 * Orders tab: the TLY Pay payments of the local records, newest first, with status filters and
 * pagination, and the detail of one payment. The list makes no request to TLY Pay.
 */
export function OrdersTab({ consoleOrigin, apiHost }: { consoleOrigin: string; apiHost: string }) {
  const [detail, setDetail] = useState<string | null>(new URLSearchParams(window.location.search).get("payment"))
  const open = (id: string | null) => {
    setDetail(id)
    window.history.replaceState(null, "", window.location.pathname + (id === null ? "" : `?payment=${encodeURIComponent(id)}`))
  }
  return detail === null
    ? <OrdersList consoleOrigin={consoleOrigin} onOpen={open} />
    : <PaymentDetail id={detail} consoleOrigin={consoleOrigin} apiHost={apiHost} onBack={() => open(null)} />
}

function OrdersList({ consoleOrigin, onOpen }: { consoleOrigin: string; onOpen: (id: string) => void }) {
  const { t } = useLingui()
  const copy = useCopy()
  const { formatCurrency, formatDate } = useLocalFormat()
  const [filter, setFilter] = useState<string>("all")
  const [page, setPage] = useState(0)
  const [data, setData] = useState<{ items: OrderRow[]; totalItems: number; counts: OrderCounts } | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let current = true
    listOrders(filter, page * PAGE_SIZE, PAGE_SIZE)
      .then((next) => { if (current) { setData(next); setFailed(false) } }, () => { if (current) setFailed(true) })
    return () => { current = false }
  }, [filter, page])

  const pages = data === null ? 1 : Math.max(1, Math.ceil(data.totalItems / PAGE_SIZE))
  return (
    <div className="flex flex-col gap-3">
      <nav className="flex flex-wrap gap-2" aria-label={t`Filter by status`}>
        {ORDER_FILTERS.map((key) => (
          <Button key={key} size="sm" variant={filter === key ? "default" : "outline"} aria-pressed={filter === key}
            onClick={() => { setFilter(key); setPage(0) }}>
            {copy.filter(key)} <span className="text-xs opacity-70">({data?.counts[key] ?? 0})</span>
          </Button>
        ))}
      </nav>
      {failed && <Alert variant="destructive"><AlertDescription><Trans>The TLY Pay order records could not be read. Reload this page to try again.</Trans></AlertDescription></Alert>}
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead><Trans>Order</Trans></TableHead>
            <TableHead><Trans>Status</Trans></TableHead>
            <TableHead><Trans>Amount</Trans></TableHead>
            <TableHead><Trans>Checkout</Trans></TableHead>
            <TableHead><Trans>Payment ID</Trans></TableHead>
            <TableHead><Trans>Updated</Trans></TableHead>
            <TableHead><span className="sr-only"><Trans>Details</Trans></span></TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {data !== null && data.items.length === 0 && (
            // The empty state only explains; connecting is the header's action, so the page has one Connect button.
            <TableRow className="hover:bg-transparent">
              <TableCell colSpan={7} className="py-12 text-center whitespace-normal">
                {filter === "all" ? (
                  <>
                    <p className="text-sm font-medium"><Trans>No TLY Pay payments yet</Trans></p>
                    <p className="mt-1 text-sm text-muted-foreground">
                      <Trans>Payments appear here when customers choose Crypto payment.</Trans>
                    </p>
                  </>
                ) : (
                  <p className="text-sm text-muted-foreground"><Trans>No payments match this filter.</Trans></p>
                )}
              </TableCell>
            </TableRow>
          )}
          {data?.items.map((row) => (
            <TableRow key={row.id}>
              <TableCell><OrderLink row={row} /></TableCell>
              <TableCell><StatusBadge badge={rowBadge(row.state, row.status)} /></TableCell>
              <TableCell>{row.amountRaw === "" ? "-" : formatCurrency(Number(row.amountRaw), row.currency)}</TableCell>
              <TableCell>{copy.mode(row.checkoutMode)}</TableCell>
              <TableCell className="whitespace-normal break-all"><PaymentLink consoleOrigin={consoleOrigin} paymentId={row.paymentId} /></TableCell>
              <TableCell>{formatDate(row.updatedAt, { dateStyle: "medium", timeStyle: "short" })}</TableCell>
              <TableCell><Button size="sm" variant="ghost" onClick={() => onOpen(row.id)}><Trans>Details</Trans></Button></TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {pages > 1 && (
        <div className="flex items-center justify-end gap-2 text-sm">
          <Button size="sm" variant="outline" disabled={page === 0} onClick={() => setPage(page - 1)}><Trans>Previous</Trans></Button>
          <span><Trans>Page {page + 1} of {pages}</Trans></span>
          <Button size="sm" variant="outline" disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}><Trans>Next</Trans></Button>
        </div>
      )}
    </div>
  )
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[12rem_1fr] gap-2 py-1 text-sm">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="break-all">{children}</dd>
    </div>
  )
}

/**
 * One payment: local facts, the live status read once from `GET /v1/payments/{id}`, the
 * notifications received for it and the Reconcile action when the live version is newer.
 */
function PaymentDetail({ id, consoleOrigin, apiHost, onBack }: { id: string; consoleOrigin: string; apiHost: string;
  onBack: () => void }) {
  const { t } = useLingui()
  const copy = useCopy()
  const { formatCurrency, formatDate } = useLocalFormat()
  const [detail, setDetail] = useState<OrderDetail | null | undefined>(undefined)
  const [result, setResult] = useState("")
  const [busy, setBusy] = useState(false)

  const load = useCallback(() => {
    readOrder(id).then(setDetail, () => setDetail(null))
  }, [id])
  useEffect(load, [load])

  const requestReconcile = async () => {
    setBusy(true)
    try {
      setResult((await reconcile(id)).result)
    } catch {
      setResult("reconcile_failed")
    } finally {
      setBusy(false)
    }
  }

  const back = <div><Button variant="ghost" size="sm" onClick={onBack}>&larr; <Trans>All TLY Pay orders</Trans></Button></div>
  if (detail === undefined) return back
  if (detail === null) {
    return <div className="flex flex-col gap-3">{back}<Alert variant="destructive"><AlertDescription>
      <Trans>No TLY Pay payment is linked to this order.</Trans></AlertDescription></Alert></div>
  }
  const row = detail.row
  const live = detail.live
  return (
    <div className="flex flex-col gap-4">
      {back}
      <ResultNotice result={result} apiHost={apiHost} />
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader><CardTitle><Trans>Order {row.orderCode}</Trans></CardTitle></CardHeader>
          <CardContent><dl>
            <Fact label={t`Vendure order`}><OrderLink row={row} />{row.orderState !== null && <span className="text-muted-foreground"> - {row.orderState}</span>}</Fact>
            <Fact label={t`Payment ID`}><PaymentLink consoleOrigin={consoleOrigin} paymentId={row.paymentId} /></Fact>
            <Fact label={t`Applied status`}><StatusBadge badge={rowBadge(row.state, row.status)} /> <span className="text-muted-foreground"><Trans>version {row.statusVersion}</Trans></span></Fact>
            <Fact label={t`Amount`}>{row.amountRaw === "" ? "-" : formatCurrency(Number(row.amountRaw), row.currency)}</Fact>
            <Fact label={t`Checkout`}>{copy.mode(row.checkoutMode)}{detail.checkoutOrigin !== null && <span className="text-muted-foreground"> - {detail.checkoutOrigin}</span>}</Fact>
            {detail.returnUrl !== null && <Fact label={t`Return page`}>{detail.returnUrl}</Fact>}
            <Fact label={t`Installation reference`}><code>{detail.clientRef ?? "-"}</code></Fact>
            {row.err !== null && <Fact label={t`Creation error`}><Trans>TLY Pay rejected the payment request ({row.err}). The customer can place the order again to retry.</Trans></Fact>}
            {row.settleErr !== null && <Fact label={t`Settlement`}><Trans>The paid payment could not be added to the Vendure order ({row.settleErr}). Review the order.</Trans></Fact>}
            {row.settledAt !== null && <Fact label={t`Settled`}>{formatDate(row.settledAt, { dateStyle: "medium", timeStyle: "short" })}</Fact>}
          </dl></CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle><Trans>Live status</Trans></CardTitle></CardHeader>
          <CardContent className="flex flex-col gap-3">
            {live === null ? (
              <p className="text-sm text-muted-foreground">{row.paymentId === null
                ? <Trans>TLY Pay has not created this payment yet.</Trans>
                : <Trans>TLY Pay could not be reached just now; the local facts are shown.</Trans>}</p>
            ) : (
              <dl>
                <Fact label={t`Status`}><StatusBadge badge={statusBadge(live.status)} /> <span className="text-muted-foreground"><Trans>version {live.statusVersion}</Trans></span></Fact>
                <Fact label={t`Activated`}>{live.activatedAt === null ? "-" : formatDate(live.activatedAt, { dateStyle: "medium", timeStyle: "short" })}</Fact>
                <Fact label={t`Expires`}>{formatDate(live.paymentExpiresAt, { dateStyle: "medium", timeStyle: "short" })}</Fact>
                <Fact label={t`Updated`}>{formatDate(live.updatedAt, { dateStyle: "medium", timeStyle: "short" })}</Fact>
              </dl>
            )}
            {live !== null && live.statusVersion !== row.statusVersion && (
              <div><Button disabled={busy} onClick={() => void requestReconcile()}><Trans>Reconcile</Trans></Button></div>
            )}
            <p className="text-xs text-muted-foreground"><Trans>On-chain transfers are shown in TLY Pay.</Trans></p>
          </CardContent>
        </Card>
      </div>
      <Card>
        <CardHeader><CardTitle><Trans>Notifications</Trans></CardTitle></CardHeader>
        <CardContent>
          {detail.events.length === 0 ? <p className="text-sm text-muted-foreground"><Trans>No notification has been received for this payment yet.</Trans></p> : (
            <Table>
              <TableHeader><TableRow>
                <TableHead><Trans>Status</Trans></TableHead>
                <TableHead><Trans>Version</Trans></TableHead>
                <TableHead><Trans>Occurred</Trans></TableHead>
                <TableHead><Trans>Received</Trans></TableHead>
                <TableHead><Trans>Processing</Trans></TableHead>
              </TableRow></TableHeader>
              <TableBody>
                {detail.events.map((event) => (
                  <TableRow key={event.eventId}>
                    <TableCell><StatusBadge badge={statusBadge(event.status)} /></TableCell>
                    <TableCell>{event.statusVersion}</TableCell>
                    <TableCell>{formatDate(event.occurredAt, { dateStyle: "medium", timeStyle: "short" })}</TableCell>
                    <TableCell>{formatDate(event.receivedAt, { dateStyle: "medium", timeStyle: "short" })}</TableCell>
                    <TableCell>{event.outcome === null ? <Trans>Pending</Trans> : event.outcome === "applied" ? <Trans>Applied</Trans> : event.outcome}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
