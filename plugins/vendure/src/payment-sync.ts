import { Connection } from "./connection"
import { isRecord, PaymentView, TlyStatus } from "./contracts"
import { AssociationStore, PaymentAssociation } from "./creation-service"
import { PublicApiClient, TlyApiError } from "./public-api"

/** Vendure side of a synchronized Payment, implemented by the plugin service on the Order APIs. */
export interface OrderPort {
  /**
   * Adds the Settled Vendure Payment for a paid Payment once: `settled`, `already_settled`, or a stable
   * code why the Order cannot take it (for example `amount_mismatch`, `order_missing`).
   */
  settle(intent: PaymentAssociation): Promise<string>
  /** Adds an Order history note for a newly applied status that needs attention. */
  note(intent: PaymentAssociation, status: TlyStatus): Promise<void>
}

export interface SyncStore extends Pick<AssociationStore, "findByPaymentId" | "recordAuthority"> {
  /** Claims settlement until `until`: `claimed`, `busy` (another worker holds it) or `settled` (done before). */
  claimSettlement(id: string, now: Date, until: Date): Promise<"claimed" | "busy" | "settled">
  finishSettlement(id: string, settled: boolean, err: string | null): Promise<void>
}

export interface SyncInbox {
  finish(paymentId: string, version: number, outcome: string): Promise<void>
  reject(paymentId: string, outcome: string): Promise<void>
}

/** Codes that end the processing of a Payment's stored Events; retrying the same data cannot succeed. */
const FINAL = new Set(["payment_association_missing", "payment_authority_mismatch", "payment_amount_mismatch"])
const PAID = new Set<TlyStatus>(["paid", "overpaid"])
const NOTED = new Set<TlyStatus>(["partially_paid", "overpaid", "review_required", "expired", "cancelled"])

/**
 * Applies the authoritative status of one local Payment: reads `GET /v1/payments/{id}` with the saved
 * connection, checks it against the stored intent (Order code, `client_ref`, exact source amount),
 * records it only when its version is newer and settles the Vendure Order once for `paid` and
 * `overpaid`. `partially_paid` and `review_required` stay out of fulfillment with an Order note.
 * A transient failure throws so the job or the scheduled sweep retries; a definitive mismatch marks
 * the stored Events with its code.
 */
export class PaymentSync {
  constructor(private readonly store: SyncStore, private readonly inbox: SyncInbox, private readonly orders: OrderPort,
    private readonly connection: () => Promise<Connection | null>, private readonly api: (apiKey: string) => Promise<PublicApiClient>,
    private readonly clientRef: () => Promise<string>, private readonly claimSecs: number) {}

  async sync(paymentId: string, now: Date = new Date()): Promise<string> {
    const intent = await this.store.findByPaymentId(paymentId)
    if (intent === null) return this.reject(paymentId, "payment_association_missing")
    const connection = await this.connection()
    // Without a connection of the same Store the Events wait for a reconnect.
    if (connection === null || connection.storeId !== intent.storeId) return "connection_unavailable"
    let view: PaymentView
    try {
      view = await (await this.api(connection.apiKey)).getPayment(paymentId)
    } catch (error) {
      if (error instanceof TlyApiError && error.rejected) return this.reject(paymentId, `api_${error.code}`)
      throw error
    }
    const mismatch = this.mismatch(intent, view, await this.clientRef())
    if (mismatch !== null) return this.reject(paymentId, mismatch)
    const before = intent.statusVersion
    const current = await this.store.recordAuthority(intent.id, view)
    if (current.statusVersion > before && NOTED.has(view.status)) await this.orders.note(current, view.status)
    let outcome = "applied"
    if (current.status !== null && PAID.has(current.status)) outcome = await this.settle(current, now)
    if (outcome === "applied" || outcome === "settled" || outcome === "already_settled") {
      await this.inbox.finish(paymentId, current.statusVersion, "applied")
    } else if (outcome !== "settle_busy") {
      await this.inbox.finish(paymentId, current.statusVersion, outcome)
    }
    return outcome
  }

  private async settle(intent: PaymentAssociation, now: Date): Promise<string> {
    const claim = await this.store.claimSettlement(intent.id, now, new Date(now.getTime() + this.claimSecs * 1000))
    if (claim === "settled") return "already_settled"
    if (claim === "busy") return "settle_busy"
    let outcome: string
    try {
      outcome = await this.orders.settle(intent)
    } catch (error) {
      await this.store.finishSettlement(intent.id, false, null)
      throw error
    }
    const settled = outcome === "settled" || outcome === "already_settled"
    await this.store.finishSettlement(intent.id, settled, settled ? null : outcome)
    return outcome
  }

  private mismatch(intent: PaymentAssociation, view: PaymentView, clientRef: string): string | null {
    if (view.orderRef !== intent.orderCode || view.clientRef !== null && view.clientRef !== clientRef) {
      return "payment_authority_mismatch"
    }
    let source: unknown
    try { source = (JSON.parse(intent.requestBody) as Record<string, unknown>).source_amount } catch { source = null }
    if (!isRecord(source) || source.currency !== view.sourceAmount.currency
      || source.amount_raw !== view.sourceAmount.amountRaw) {
      return "payment_amount_mismatch"
    }
    return null
  }

  private async reject(paymentId: string, code: string): Promise<string> {
    if (FINAL.has(code) || code.startsWith("api_")) await this.inbox.reject(paymentId, code)
    return code
  }
}
