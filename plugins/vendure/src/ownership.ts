import { AssociationStore, PaymentAssociation, TlyPayCreationService } from "./creation-service"
import { InvalidEventPayment, SignedPaymentEvent, SignedPaymentFields, validateEventPayment } from "./signed-webhook"

/**
 * What the host Webhook route does with a verified event. Every active Webhook of the TLY Store
 * receives every Payment event, so events created by other installations arrive here too.
 * - `process`: store the event, hand it to the worker and answer 204 once it is stored, also when its
 *   Event ID is already stored. Answer 503 only while storage temporarily fails. `payment` carries the
 *   validated Payment fields of the event.
 * - `reject`: answer 400 without storing and log it; the signed event of a known local Payment has
 *   invalid Payment fields, so retrying cannot fix it.
 * - `retry`: answer 503 without storing; replaying this installation's creation intent failed
 *   transiently, so TLY Pay retries the event.
 * - `ignore`: answer 204 without storing. `no_intent` carries this installation's marker but no
 *   local intent creates that Payment and should be logged.
 */
export type OwnershipDecision =
  | { action: "process"; association: PaymentAssociation; payment: SignedPaymentFields }
  | { action: "reject"; httpStatus: 400; reason: "invalid_payment" }
  | { action: "retry"; httpStatus: 503 }
  | { action: "ignore"; httpStatus: 204; reason: "foreign" | "unknown_payment" | "no_intent" }

/**
 * An unknown Payment carrying this installation's `client_ref` may have been created by a request
 * whose response was lost; replaying the matching `creating` intents binds it before processing.
 * The Payment fields are validated only for a known Payment, so another installation's event is
 * ignored whatever its source.
 */
export async function decideOwnership(event: SignedPaymentEvent, clientRef: string,
  associations: Pick<AssociationStore, "findByPaymentId">,
  creation: Pick<TlyPayCreationService, "recoverForEvent">): Promise<OwnershipDecision> {
  if (event.clientRef !== null && event.clientRef !== clientRef) {
    return { action: "ignore", httpStatus: 204, reason: "foreign" }
  }
  const association = await associations.findByPaymentId(event.paymentId)
  if (association !== null) return processKnown(event, association)
  if (event.clientRef === null) return { action: "ignore", httpStatus: 204, reason: "unknown_payment" }
  if (event.orderRef === null) return { action: "ignore", httpStatus: 204, reason: "no_intent" }
  const recovery = await creation.recoverForEvent(event.orderRef, event.paymentId)
  if (recovery.outcome === "bound") return processKnown(event, recovery.association)
  if (recovery.outcome === "pending") return { action: "retry", httpStatus: 503 }
  return { action: "ignore", httpStatus: 204, reason: "no_intent" }
}

function processKnown(event: SignedPaymentEvent, association: PaymentAssociation): OwnershipDecision {
  try { return { action: "process", association, payment: validateEventPayment(event) } }
  catch (error) {
    if (error instanceof InvalidEventPayment) return { action: "reject", httpStatus: 400, reason: "invalid_payment" }
    throw error
  }
}
