import { randomUUID } from "node:crypto"
import { TransactionalConnection } from "@vendure/core"
import { Brackets, Column, Entity, Index, IsNull, LessThan, PrimaryColumn } from "typeorm"
import { PaymentView, TlyStatus } from "./contracts"
import { AssociationInput, AssociationStore, PaymentAssociation } from "./creation-service"

/**
 * One Payment creation intent of an Order and the TLY Pay Payment it created.
 * @category Entities
 */
@Entity("tlypay_vd_payment_intent")
export class TlyPayPaymentIntent {
  @PrimaryColumn({ type: "varchar", length: 36 }) id!: string
  @Index() @Column({ type: "varchar", length: 128 }) channelToken!: string
  @Index() @Column({ type: "varchar", length: 128 }) orderCode!: string
  @Column({ type: "varchar", length: 64 }) paymentMethodCode!: string
  @Column({ type: "int" }) attemptNo!: number
  @Column({ type: "varchar", length: 32 }) storeId!: string
  @Index({ unique: true }) @Column({ type: "varchar", length: 255 }) idempotencyKey!: string
  /** Hash of Store, Channel, Order, method, attempt and body: one intent per Order attempt. */
  @Index({ unique: true }) @Column({ type: "varchar", length: 64 }) requestHash!: string
  @Column({ type: "text" }) requestBody!: string
  @Index() @Column({ type: "varchar", length: 16 }) state!: "creating" | "bound" | "failed"
  @Column({ type: "varchar", length: 64, nullable: true }) err!: string | null
  @Column({ type: Date }) createdAt!: Date
  @Column({ type: Date }) updatedAt!: Date
  @Column({ type: Date, nullable: true }) lastAttemptAt!: Date | null
  @Index({ unique: true }) @Column({ type: "varchar", length: 22, nullable: true }) paymentId!: string | null
  @Column({ type: "varchar", length: 512, nullable: true }) hostedUrl!: string | null
  @Index() @Column({ type: "varchar", length: 32, nullable: true }) status!: TlyStatus | null
  @Column({ type: "int", default: 0 }) statusVersion!: number
  /** Settlement of the Vendure Order: claim lease, completion time and the last anomaly code. */
  @Column({ type: Date, nullable: true }) settleClaimUntil!: Date | null
  @Column({ type: Date, nullable: true }) settledAt!: Date | null
  @Column({ type: "varchar", length: 64, nullable: true }) settleErr!: string | null
}

/**
 * One verified Webhook Event of a local Payment, stored before it is acknowledged.
 * @category Entities
 */
@Entity("tlypay_vd_event")
export class TlyPayEvent {
  @PrimaryColumn({ type: "varchar", length: 22 }) eventId!: string
  @Index() @Column({ type: "varchar", length: 22 }) paymentId!: string
  @Column({ type: "varchar", length: 32 }) status!: string
  @Column({ type: "int" }) statusVersion!: number
  @Column({ type: "varchar", length: 40 }) occurredAt!: string
  @Column({ type: "varchar", length: 64 }) bodyHash!: string
  @Column({ type: Date }) receivedAt!: Date
  /** Null until processed: `applied` or a stable code why the Event was not applied. */
  @Index() @Column({ type: "varchar", length: 64, nullable: true }) outcome!: string | null
  @Column({ type: Date, nullable: true }) processedAt!: Date | null
  @Column({ type: Date, nullable: true }) lastAttemptAt!: Date | null
}

export type StoredEvent = Pick<TlyPayEvent, "eventId" | "paymentId" | "status" | "statusVersion" | "occurredAt"
  | "bodyHash" | "receivedAt" | "outcome" | "processedAt">

/** Status filters of the Orders view, as in the WooCommerce plugin. */
export const ORDER_FILTERS: Record<string, string[]> = {
  all: [],
  open: ["open"],
  paid: ["paid"],
  attention: ["partially_paid", "overpaid", "review_required"],
  closed: ["expired", "cancelled"],
  creating: ["creating"],
}

export type IntentRow = PaymentAssociation & { updatedAt: Date; settledAt: Date | null; settleErr: string | null }

function toAssociation(row: TlyPayPaymentIntent): IntentRow {
  return {
    id: row.id, channelToken: row.channelToken, orderCode: row.orderCode, paymentMethodCode: row.paymentMethodCode,
    attemptNo: row.attemptNo, storeId: row.storeId, idempotencyKey: row.idempotencyKey, requestHash: row.requestHash,
    requestBody: row.requestBody, state: row.state, err: row.err, createdAt: row.createdAt,
    lastAttemptAt: row.lastAttemptAt, paymentId: row.paymentId, hostedUrl: row.hostedUrl, status: row.status,
    statusVersion: row.statusVersion, updatedAt: row.updatedAt, settledAt: row.settledAt, settleErr: row.settleErr,
  }
}

/**
 * Intents on the raw autocommit connection: `reserve` commits before `POST /v1/payments`, outside
 * the host request transaction, so a rolled back request cannot lose the idempotency key.
 */
export class TypeOrmAssociationStore implements AssociationStore {
  constructor(private readonly connection: TransactionalConnection, private readonly batchSize: number) {}

  private repository() {
    return this.connection.rawConnection.getRepository(TlyPayPaymentIntent)
  }

  private async one(where: { id: string } | { paymentId: string } | { requestHash: string }): Promise<IntentRow | null> {
    const row = await this.repository().findOne({ where })
    return row === null ? null : toAssociation(row)
  }

  async reserve(input: AssociationInput): Promise<PaymentAssociation> {
    const now = new Date()
    await this.repository().createQueryBuilder().insert().into(TlyPayPaymentIntent).values({
      ...input, id: randomUUID(), state: "creating", err: null, createdAt: now, updatedAt: now, lastAttemptAt: null,
      paymentId: null, hostedUrl: null, status: null, statusVersion: 0, settleClaimUntil: null, settledAt: null,
      settleErr: null,
    }).orIgnore().execute()
    const row = await this.one({ requestHash: input.requestHash })
    if (row === null) throw new TypeError("Vendure Payment association was not persisted")
    return row
  }

  async bindPayment(id: string, paymentId: string, hostedUrl: string): Promise<PaymentAssociation> {
    await this.repository().createQueryBuilder().update(TlyPayPaymentIntent)
      .set({ paymentId, hostedUrl, state: "bound", err: null, updatedAt: new Date() })
      .where("id = :id", { id })
      .andWhere(new Brackets((qb) => qb.where("paymentId IS NULL").orWhere("paymentId = :paymentId", { paymentId })))
      .execute()
    return this.require(id)
  }

  async markFailed(id: string, err: string): Promise<void> {
    await this.repository().update({ id, state: "creating" }, { state: "failed", err, updatedAt: new Date() })
  }

  async recordAttempt(id: string, at: Date): Promise<void> {
    await this.repository().update({ id, state: "creating" }, { lastAttemptAt: at })
  }

  async recordAuthority(id: string, view: PaymentView): Promise<PaymentAssociation> {
    await this.repository().createQueryBuilder().update(TlyPayPaymentIntent)
      .set({ status: view.status, statusVersion: view.statusVersion, updatedAt: new Date() })
      .where("id = :id AND paymentId = :paymentId AND statusVersion < :version",
        { id, paymentId: view.paymentId, version: view.statusVersion })
      .execute()
    return this.require(id)
  }

  findByPaymentId(paymentId: string): Promise<IntentRow | null> {
    return this.one({ paymentId })
  }

  findById(id: string): Promise<IntentRow | null> {
    return this.one({ id })
  }

  async findOrderIntents(channelToken: string, orderCode: string): Promise<PaymentAssociation[]> {
    const rows = await this.repository().find({ where: { channelToken, orderCode }, order: { createdAt: "DESC" } })
    return rows.map(toAssociation)
  }

  async findCreatingIntents(orderCode: string): Promise<PaymentAssociation[]> {
    const rows = await this.repository().find({ where: { orderCode, state: "creating" }, order: { createdAt: "DESC" } })
    return rows.map(toAssociation)
  }

  async findRecoverable(createdBefore: Date): Promise<PaymentAssociation[]> {
    const rows = await this.repository().createQueryBuilder("intent")
      .addSelect("CASE WHEN intent.lastAttemptAt IS NULL THEN 0 ELSE 1 END", "attempted")
      .where("intent.state = :state AND intent.createdAt < :before", { state: "creating", before: createdBefore })
      .orderBy("attempted", "ASC")
      .addOrderBy("intent.lastAttemptAt", "ASC")
      .addOrderBy("intent.createdAt", "ASC")
      .limit(this.batchSize)
      .getMany()
    return rows.map(toAssociation)
  }

  /** Claims settlement of one intent until `until`; see `SyncStore.claimSettlement`. */
  async claimSettlement(id: string, now: Date, until: Date): Promise<"claimed" | "busy" | "settled"> {
    const result = await this.repository().createQueryBuilder().update(TlyPayPaymentIntent)
      .set({ settleClaimUntil: until })
      .where("id = :id AND settledAt IS NULL", { id })
      .andWhere(new Brackets((qb) => qb.where("settleClaimUntil IS NULL").orWhere("settleClaimUntil < :now", { now })))
      .execute()
    if (result.affected === 1) return "claimed"
    const row = await this.repository().findOne({ where: { id } })
    return row?.settledAt != null ? "settled" : "busy"
  }

  async finishSettlement(id: string, settled: boolean, err: string | null): Promise<void> {
    await this.repository().update({ id }, {
      settleClaimUntil: null, settledAt: settled ? new Date() : null, settleErr: err, updatedAt: new Date(),
    })
  }

  /**
   * One page of the Orders view, newest first, with counts per status filter. `channelToken` null
   * lists every Channel.
   */
  async list(filter: string, skip: number, take: number,
    channelToken: string | null): Promise<{ items: IntentRow[]; totalItems: number; counts: Record<string, number> }> {
    const scoped = () => {
      const qb = this.repository().createQueryBuilder("intent")
      // One row per Order: its latest intent.
      const latest = qb.subQuery().select("MAX(latest.attemptNo)").from(TlyPayPaymentIntent, "latest")
        .where("latest.orderCode = intent.orderCode AND latest.channelToken = intent.channelToken").getQuery()
      qb.where(`intent.attemptNo = ${latest}`)
      if (channelToken !== null) qb.andWhere("intent.channelToken = :channelToken", { channelToken })
      return qb
    }
    const grouped: { state: string; status: string | null; count: string }[] = await scoped()
      .select("intent.state", "state").addSelect("intent.status", "status").addSelect("COUNT(*)", "count")
      .groupBy("intent.state").addGroupBy("intent.status").getRawMany()
    const counts: Record<string, number> = Object.fromEntries(Object.keys(ORDER_FILTERS).map((key) => [key, 0]))
    for (const group of grouped) {
      const key = group.state === "bound" ? group.status ?? "open" : group.state
      const amount = Number(group.count)
      counts.all = (counts.all ?? 0) + amount
      for (const [name, statuses] of Object.entries(ORDER_FILTERS)) {
        if (statuses.includes(key)) counts[name] = (counts[name] ?? 0) + amount
      }
    }
    const statuses = ORDER_FILTERS[filter] ?? []
    const qb = scoped()
    if (statuses.includes("creating")) qb.andWhere("intent.state = 'creating'")
    else if (statuses.length > 0) qb.andWhere("intent.state = 'bound' AND intent.status IN (:...statuses)", { statuses })
    const [rows, totalItems] = await qb.orderBy("intent.createdAt", "DESC").offset(skip).limit(take).getManyAndCount()
    return { items: rows.map(toAssociation), totalItems, counts }
  }

  private async require(id: string): Promise<IntentRow> {
    const row = await this.one({ id })
    if (row === null) throw new TypeError("Vendure Payment association was not persisted")
    return row
  }
}

/** Verified Events of local Payments, written on the raw autocommit connection before acknowledging. */
export class TypeOrmEventInbox {
  constructor(private readonly connection: TransactionalConnection, private readonly batchSize: number) {}

  private repository() {
    return this.connection.rawConnection.getRepository(TlyPayEvent)
  }

  /**
   * Stores one Event: `stored` (new, or the same Event ID with the same content) or `conflict` (same
   * Event ID with other content; the stored Event is kept).
   */
  async store(event: Omit<StoredEvent, "outcome" | "processedAt">): Promise<"stored" | "conflict"> {
    await this.repository().createQueryBuilder().insert().into(TlyPayEvent)
      .values({ ...event, outcome: null, processedAt: null, lastAttemptAt: null }).orIgnore().execute()
    const stored = await this.repository().findOne({ where: { eventId: event.eventId } })
    if (stored === null) throw new TypeError("TLY Pay Event was not persisted")
    return stored.bodyHash === event.bodyHash ? "stored" : "conflict"
  }

  async forPayment(paymentId: string): Promise<StoredEvent[]> {
    return this.repository().find({ where: { paymentId }, order: { statusVersion: "DESC", receivedAt: "DESC" } })
  }

  /** Marks the unprocessed Events of a Payment up to `version` with their outcome. */
  async finish(paymentId: string, version: number, outcome: string): Promise<void> {
    await this.repository().createQueryBuilder().update(TlyPayEvent)
      .set({ outcome, processedAt: new Date() })
      .where("paymentId = :paymentId AND outcome IS NULL AND statusVersion <= :version", { paymentId, version })
      .execute()
  }

  /** Marks every unprocessed Event of a Payment that cannot be applied, with the reason. */
  async reject(paymentId: string, outcome: string): Promise<void> {
    await this.repository().update({ paymentId, outcome: IsNull() }, { outcome, processedAt: new Date() })
  }

  /** Payments with unprocessed Events received before `before`, least recently attempted first. */
  async duePayments(before: Date, now: Date): Promise<string[]> {
    const rows = await this.repository().find({
      where: { outcome: IsNull(), receivedAt: LessThan(before) },
      order: { lastAttemptAt: "ASC", receivedAt: "ASC" }, take: this.batchSize,
    })
    const ids = [...new Set(rows.map((row) => row.paymentId))]
    if (ids.length > 0) {
      await this.repository().createQueryBuilder().update(TlyPayEvent).set({ lastAttemptAt: now })
        .where("paymentId IN (:...ids) AND outcome IS NULL", { ids }).execute()
    }
    return ids
  }
}
