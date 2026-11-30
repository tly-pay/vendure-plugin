import { Injector, LanguageCode, PaymentMethodEligibilityChecker, PaymentMethodHandler } from "@vendure/core"
import { CHECKER_CODE, HANDLER_CODE, TlyPayService } from "./service"

let service: TlyPayService | undefined

/**
 * Settles only the Vendure Payment the plugin itself adds after `GET /v1/payments/{id}` reported this
 * Order's Payment as paid: same Order, Channel and amount. Shop API `addPaymentToOrder` is refused;
 * storefronts start TLY Pay with the `createTlyPayPayment` mutation.
 * @category Payment
 */
export const tlyPayPaymentHandler = new PaymentMethodHandler({
  code: HANDLER_CODE,
  description: [{ languageCode: LanguageCode.en, value: "TLY Pay crypto payment" }],
  args: {},
  init(injector: Injector) {
    service = injector.get(TlyPayService)
  },
  createPayment: async (ctx, order, amount, _args, metadata) => {
    if (ctx.apiType !== "admin" || service === undefined) {
      throw new Error("Start TLY Pay with the createTlyPayPayment mutation")
    }
    const paymentId = await service.verifySettlement(ctx, order, amount, metadata.paymentId)
    if (paymentId === null) {
      return { amount, state: "Declined" as const, errorMessage: "TLY Pay has not confirmed this payment" }
    }
    return { amount, state: "Settled" as const, transactionId: paymentId, metadata: { public: { paymentId } } }
  },
  settlePayment: async () => ({ success: true }),
})

/**
 * Makes the payment method eligible only while the saved connection is ready, the Store has a
 * verified wallet (`payments_ready`) and the Order uses the Store currency. Vendure checks it again
 * when the plugin settles a verified paid Payment, which stays eligible after such a change.
 * @category Payment
 */
export const tlyPayEligibilityChecker = new PaymentMethodEligibilityChecker({
  code: CHECKER_CODE,
  description: [{ languageCode: LanguageCode.en, value: "TLY Pay connection and wallet are ready" }],
  args: {},
  init(injector: Injector) {
    service = injector.get(TlyPayService)
  },
  check: async (ctx, order) => service !== undefined
    && (await service.eligible(order) || await service.settlable(ctx, order)),
})
