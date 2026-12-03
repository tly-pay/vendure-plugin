import { readFile } from "node:fs/promises"
import { Controller, Get, Param, Post, Query as QueryParam, Req, Res } from "@nestjs/common"
import { Args, Mutation, Query, Resolver } from "@nestjs/graphql"
import { Allow, Ctx, Logger, Permission, RequestContext, UserInputError } from "@vendure/core"
import type { NextFunction, Request, Response } from "express"
import gql from "graphql-tag"
import { expiredReturnPage } from "./connect-flow"
import { WebhookAnswer } from "./connection-check"
import { CheckoutRejected } from "./creation-service"
import { TlyPayService } from "./service"

const LOG_CONTEXT = "TlyPay"
/** Largest Webhook body the plugin reads; `verifySignedEvent` accepts the same limit. */
export const MAX_WEBHOOK_BYTES = 65_536

const SHARED_TYPES = `
  type TlyPayCheckoutIcon { mark: String!, label: String!, iconUrl: String! }
`

export const shopApiExtensions = gql`
  ${SHARED_TYPES}
  type TlyPayCheckout {
    available: Boolean!
    checkoutMode: String!
    widgetScriptUrl: String!
    widgetActionTimeoutSecs: Int!
    paidStatuses: [String!]!
    title: String!
    coinNames: String
    icons: [TlyPayCheckoutIcon!]!
  }
  type TlyPayPaymentSession {
    paymentId: String!
    checkoutMode: String!
    hostedUrl: String!
    returnUrl: String
    widgetScriptUrl: String!
    widgetActionTimeoutSecs: Int!
    paidStatuses: [String!]!
  }
  extend type Query { tlyPayCheckout: TlyPayCheckout! }
  extend type Mutation { createTlyPayPayment(returnUrl: String): TlyPayPaymentSession! }
`

/** Intent ids are UUID strings, typed `String` so Vendure's entity ID codec leaves them unchanged. */
export const adminApiExtensions = gql`
  ${SHARED_TYPES}
  type TlyPayAsset { symbol: String!, name: String!, networks: [String!]! }
  type TlyPayCheckoutIconOption { mark: String!, label: String!, iconUrl: String!, accepted: Boolean! }
  type TlyPayStatus {
    connected: Boolean!
    state: String!
    displayName: String!
    storeId: String!
    currency: String!
    merchantDomain: String!
    paymentsReady: Boolean!
    paymentAssets: [TlyPayAsset!]!
    lastErr: String!
    unverified: Boolean!
    validatedAt: Int!
    webhookUrl: String!
    releaseComplete: Boolean!
    consoleOrigin: String!
    apiHost: String!
    checkoutMode: String!
    checkoutIcons: [String!]!
    checkoutIconOptions: [TlyPayCheckoutIconOption!]!
    checkoutCoinNames: Boolean!
    checkoutTitle: String!
    paymentMethodId: ID
    siteMode: String!
    channelCurrency: String!
    paymentMethod: String!
  }
  type TlyPayResult { result: String!, retry: Boolean! }
  type TlyPayStart { url: String, result: String! }
  type TlyPayOrderRow {
    id: String!
    orderCode: String!
    orderId: ID
    orderState: String
    state: String!
    status: String
    statusVersion: Int!
    amountRaw: String!
    currency: String!
    checkoutMode: String!
    paymentId: String
    err: String
    settleErr: String
    settledAt: DateTime
    createdAt: DateTime!
    updatedAt: DateTime!
  }
  type TlyPayOrderCounts { all: Int!, open: Int!, paid: Int!, attention: Int!, closed: Int!, creating: Int! }
  type TlyPayOrderList { items: [TlyPayOrderRow!]!, totalItems: Int!, counts: TlyPayOrderCounts! }
  type TlyPayEventRow {
    eventId: String!
    status: String!
    statusVersion: Int!
    occurredAt: String!
    receivedAt: DateTime!
    outcome: String
    processedAt: DateTime
  }
  type TlyPayLivePayment {
    status: String!
    statusVersion: Int!
    activatedAt: String
    paymentExpiresAt: String!
    updatedAt: String!
  }
  type TlyPayOrderDetail {
    row: TlyPayOrderRow!
    checkoutOrigin: String
    returnUrl: String
    clientRef: String
    live: TlyPayLivePayment
    liveErr: String
    events: [TlyPayEventRow!]!
  }
  extend type Query {
    tlyPayStatus: TlyPayStatus!
    tlyPayOrders(filter: String, skip: Int, take: Int): TlyPayOrderList!
    tlyPayOrder(id: String!): TlyPayOrderDetail
    tlyPayOrderIntent(orderCode: String!): String
  }
  extend type Mutation {
    tlyPayCheckConnection: TlyPayStatus!
    tlyPayStartConnect(adminUrl: String!, popup: Boolean!): TlyPayStart!
    tlyPayCompleteConnect(state: String!, code: String!): TlyPayResult!
    tlyPayRetryConnect(state: String!): TlyPayResult!
    tlyPayDisconnect(confirm: Boolean!): TlyPayResult!
    tlyPaySetCheckoutMode(mode: String!): TlyPayResult!
    tlyPaySetCheckoutAppearance(marks: [String!]!, coinNames: Boolean!): TlyPayResult!
    tlyPaySyncCheckoutIcons: TlyPayResult!
    tlyPaySetSiteMode(mode: String!): TlyPayResult!
    tlyPayReconcile(id: String!): TlyPayResult!
    tlyPayCreatePaymentMethod(name: String!): TlyPayResult!
  }
`

@Resolver()
export class TlyPayShopResolver {
  constructor(private readonly service: TlyPayService) {}

  @Query()
  tlyPayCheckout(@Ctx() ctx: RequestContext) {
    return this.service.presentation(ctx)
  }

  @Mutation()
  async createTlyPayPayment(@Ctx() ctx: RequestContext, @Args() args: { returnUrl?: string | null }) {
    try {
      return await this.service.createPayment(ctx, args.returnUrl ?? null)
    } catch (error) {
      if (error instanceof CheckoutRejected) throw new UserInputError(error.code)
      throw error
    }
  }
}

@Resolver()
export class TlyPayAdminResolver {
  constructor(private readonly service: TlyPayService) {}

  private async status(ctx: RequestContext) {
    const release = await this.service.release()
    const status = await this.service.status()
    const chosen = await this.service.chosenMarks(status.paymentAssets)
    const title = await this.service.checkoutTitle(ctx)
    return {
      ...status,
      releaseComplete: release !== null,
      consoleOrigin: release?.consoleOrigin ?? "",
      apiHost: release === null ? "" : new URL(release.apiOrigin).host,
      checkoutMode: await this.service.checkoutSettings.get(),
      checkoutIcons: chosen,
      checkoutIconOptions: this.service.iconOptions(status.paymentAssets, chosen),
      checkoutCoinNames: await this.service.coinNameSettings.get(),
      checkoutTitle: title.title,
      paymentMethodId: title.methodId,
      siteMode: await this.service.siteSettings.get(),
      channelCurrency: ctx.channel.defaultCurrencyCode,
      paymentMethod: await this.service.methodState(ctx),
    }
  }

  @Query()
  @Allow(Permission.ReadSettings)
  tlyPayStatus(@Ctx() ctx: RequestContext) {
    return this.status(ctx)
  }

  @Query()
  @Allow(Permission.ReadOrder)
  tlyPayOrders(@Ctx() ctx: RequestContext, @Args() args: { filter?: string | null; skip?: number | null; take?: number | null }) {
    return this.service.listOrders(ctx, args.filter ?? "all", args.skip ?? 0, args.take ?? 0)
  }

  @Query()
  @Allow(Permission.ReadOrder)
  tlyPayOrder(@Ctx() ctx: RequestContext, @Args() args: { id: string }) {
    return this.service.orderDetail(ctx, String(args.id))
  }

  @Query()
  @Allow(Permission.ReadOrder)
  tlyPayOrderIntent(@Ctx() ctx: RequestContext, @Args() args: { orderCode: string }) {
    return this.service.intentForOrder(ctx, args.orderCode)
  }

  @Mutation()
  @Allow(Permission.UpdateSettings)
  async tlyPayCheckConnection(@Ctx() ctx: RequestContext) {
    await this.service.refreshConnection()
    return this.status(ctx)
  }

  @Mutation()
  @Allow(Permission.UpdateSettings)
  tlyPayStartConnect(@Ctx() ctx: RequestContext, @Args() args: { adminUrl: string; popup: boolean }) {
    return this.service.start(ctx, args.adminUrl, args.popup)
  }

  @Mutation()
  @Allow(Permission.UpdateSettings)
  tlyPayCompleteConnect(@Ctx() ctx: RequestContext, @Args() args: { state: string; code: string }) {
    return this.service.complete(ctx, args.state, args.code)
  }

  @Mutation()
  @Allow(Permission.UpdateSettings)
  tlyPayRetryConnect(@Ctx() ctx: RequestContext, @Args() args: { state: string }) {
    return this.service.complete(ctx, args.state, null)
  }

  @Mutation()
  @Allow(Permission.UpdateSettings)
  tlyPayDisconnect(@Args() args: { confirm: boolean }) {
    return this.service.disconnect(args.confirm)
  }

  @Mutation()
  @Allow(Permission.UpdateSettings)
  async tlyPaySetCheckoutMode(@Args() args: { mode: string }) {
    const saved = await this.service.checkoutSettings.set(args.mode)
    return { result: saved ? "checkout_mode_saved" : "checkout_mode_invalid", retry: false }
  }

  /**
   * Saves the checkout appearance: the marks replace the choice exactly (none is a valid choice) and the
   * coin names switch is stored beside them. The title is the payment method's own name and is not
   * saved here.
   */
  @Mutation()
  @Allow(Permission.UpdateSettings)
  async tlyPaySetCheckoutAppearance(@Args() args: { marks: unknown; coinNames: unknown }) {
    const saved = typeof args.coinNames === "boolean" && await this.service.iconSettings.set(args.marks)
    if (saved) await this.service.coinNameSettings.set(args.coinNames === true)
    return { result: saved ? "checkout_icons_saved" : "checkout_icons_invalid", retry: false }
  }

  /** Runs the connection check, then selects exactly the coins the Store accepts now. */
  @Mutation()
  @Allow(Permission.UpdateSettings)
  tlyPaySyncCheckoutIcons() {
    return this.service.syncCheckoutIcons()
  }

  /** Switches the TLY Pay site; the saved connection is kept and the store connects again. */
  @Mutation()
  @Allow(Permission.UpdateSettings)
  async tlyPaySetSiteMode(@Args() args: { mode: string }) {
    const saved = await this.service.siteSettings.set(args.mode)
    return { result: saved ? "site_saved" : "site_invalid", retry: false }
  }

  @Mutation()
  @Allow(Permission.UpdateOrder)
  tlyPayReconcile(@Ctx() ctx: RequestContext, @Args() args: { id: string }) {
    return this.service.reconcile(ctx, String(args.id))
  }

  @Mutation()
  @Allow(Permission.CreatePaymentMethod)
  tlyPayCreatePaymentMethod(@Ctx() ctx: RequestContext, @Args() args: { name: string }) {
    return this.service.createMethod(ctx, args.name)
  }
}

type RawRequest = Request & { tlyPayRawBody?: Buffer; _body?: boolean }

/**
 * Reads the exact Webhook bytes before Vendure's JSON body parser, which skips a request already
 * marked as parsed. Bodies over the limit are answered 413 without reading further.
 */
export function rawWebhookBody(req: RawRequest, res: Response, next: NextFunction): void {
  if (req.method !== "POST") { next(); return }
  const chunks: Buffer[] = []
  let size = 0
  let done = false
  req.on("data", (chunk: Buffer) => {
    if (done) return
    size += chunk.byteLength
    if (size > MAX_WEBHOOK_BYTES) {
      done = true
      res.status(413).end()
      req.destroy()
      return
    }
    chunks.push(chunk)
  })
  req.on("end", () => {
    if (done) return
    done = true
    req.tlyPayRawBody = Buffer.concat(chunks)
    req._body = true
    next()
  })
  req.on("error", (error) => {
    if (done) return
    done = true
    next(error)
  })
}

/**
 * The public routes registered for Vendure in the platform connection registry: the Webhook
 * `POST /tly-pay/webhook` and the connection callback `GET /tly-pay/connect/return`, plus the
 * bundled coin icons the storefront shows beside the checkout title.
 */
@Controller("tly-pay")
export class TlyPayController {
  constructor(private readonly service: TlyPayService) {}

  @Post("webhook")
  async webhook(@Req() req: RawRequest, @Res() res: Response): Promise<void> {
    const headers: Record<string, string | undefined> = {}
    for (const name of ["content-type", "x-tly-webhook-id", "x-tly-webhook-timestamp", "x-tly-webhook-signature"]) {
      const value = req.headers[name]
      headers[name] = typeof value === "string" ? value : undefined
    }
    let answer: WebhookAnswer
    try {
      answer = req.tlyPayRawBody === undefined ? { status: 400 }
        : await this.service.webhook(new Uint8Array(req.tlyPayRawBody), headers)
    } catch (error) {
      Logger.error(`Webhook handling failed: ${(error as Error).message}`, LOG_CONTEXT)
      answer = { status: 503 }
    }
    for (const [name, value] of Object.entries(answer.headers ?? {})) res.setHeader(name, value)
    // A connection check answer is signed over these exact bytes, so they are written unchanged.
    if (answer.body === undefined) res.status(answer.status).end()
    else res.status(answer.status).end(answer.body)
  }

  /**
   * Needs no session: forwards `state` and `code` to the Dashboard page that started the connection. With
   * nothing pending (completed, cancelled, disconnected) it answers the expired page of `expiredReturnPage`.
   */
  @Get("connect/return")
  async connectReturn(@QueryParam("state") state: unknown, @QueryParam("code") code: unknown,
    @Res() res: Response): Promise<void> {
    let target: string | null = null
    try {
      target = typeof state === "string" ? await this.service.flow.returnTarget(state, typeof code === "string" ? code : "") : null
    } catch (error) {
      Logger.warn(`Connection return failed: ${(error as Error).message}`, LOG_CONTEXT)
    }
    res.setHeader("Cache-Control", "no-store")
    res.setHeader("Referrer-Policy", "no-referrer")
    if (target !== null) {
      res.redirect(302, target)
      return
    }
    const page = expiredReturnPage()
    res.setHeader("Content-Type", "text/html; charset=utf-8")
    res.setHeader("X-Content-Type-Options", "nosniff")
    res.setHeader("Content-Security-Policy", page.csp)
    res.status(200).send(page.html)
  }

  @Get("coins/:file")
  async coin(@Param("file") file: string, @Res() res: Response): Promise<void> {
    const path = this.service.coinPath(file)
    if (path === null) {
      res.status(404).end()
      return
    }
    res.setHeader("Content-Type", "image/svg+xml")
    res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'")
    res.setHeader("X-Content-Type-Options", "nosniff")
    res.status(200).send(await readFile(path))
  }
}
