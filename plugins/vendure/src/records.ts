import { Column, Entity, PrimaryColumn, UpdateDateColumn } from "typeorm"
import { TransactionalConnection } from "@vendure/core"
import { SecretBox } from "./secret-box"

/** Names of the sealed records: the active connection and the pending authorization. */
export type RecordName = "connection" | "pending_connect"

export type StoredRecord = { value: string; revision: number }

/**
 * Raw persistence of sealed records with compare-and-set on `revision`, so a check that ran against
 * an older connection never overwrites a replacement saved meanwhile.
 */
export interface RecordStore {
  get(name: RecordName): Promise<StoredRecord | null>
  /** Inserts when `expectedRevision` is null, otherwise updates only that revision; false on conflict. */
  put(name: RecordName, value: string, expectedRevision: number | null): Promise<boolean>
  delete(name: RecordName): Promise<void>
}

/**
 * One sealed JSON record; the value column holds only AES-256-GCM ciphertext.
 * @category Entities
 */
@Entity("tlypay_vd_record")
export class TlyPayRecord {
  @PrimaryColumn({ type: "varchar", length: 32 })
  name!: string

  @Column({ type: "text" })
  value!: string

  @Column({ type: "int" })
  revision!: number

  @UpdateDateColumn()
  updatedAt!: Date
}

/** Uses the raw autocommit connection, outside any host request transaction. */
export class TypeOrmRecordStore implements RecordStore {
  constructor(private readonly connection: TransactionalConnection) {}

  private repository() {
    return this.connection.rawConnection.getRepository(TlyPayRecord)
  }

  async get(name: RecordName): Promise<StoredRecord | null> {
    const row = await this.repository().findOne({ where: { name } })
    return row === null ? null : { value: row.value, revision: row.revision }
  }

  async put(name: RecordName, value: string, expectedRevision: number | null): Promise<boolean> {
    if (expectedRevision === null) {
      try {
        await this.repository().insert({ name, value, revision: 1 })
        return true
      } catch {
        // The primary key rejects a concurrent insert; the caller rereads.
        return false
      }
    }
    const result = await this.repository().createQueryBuilder().update(TlyPayRecord)
      .set({ value, revision: expectedRevision + 1 })
      .where("name = :name AND revision = :revision", { name, revision: expectedRevision })
      .execute()
    return result.affected === 1
  }

  async delete(name: RecordName): Promise<void> {
    await this.repository().delete({ name })
  }
}

export type Snapshot<T> = { data: T; revision: number }

/** JSON records sealed with the SecretBox; reading a record sealed with another key throws. */
export class SealedRecords {
  constructor(private readonly store: RecordStore, private readonly box: SecretBox) {}

  async read<T>(name: RecordName): Promise<Snapshot<T> | null> {
    const row = await this.store.get(name)
    if (row === null) return null
    return { data: JSON.parse(this.box.open(name, row.value)) as T, revision: row.revision }
  }

  /** Replaces the record read as `expected` (null: not present); false when it changed meanwhile. */
  async replace<T>(name: RecordName, expected: Snapshot<T> | null, data: T): Promise<boolean> {
    return this.store.put(name, this.box.seal(name, JSON.stringify(data)), expected?.revision ?? null)
  }

  /** Writes the record whatever it holds now, also over a value sealed with another key. */
  async overwrite<T>(name: RecordName, data: T): Promise<void> {
    const sealed = this.box.seal(name, JSON.stringify(data))
    const row = await this.store.get(name)
    if (!await this.store.put(name, sealed, row?.revision ?? null)) throw new RecordConflict()
  }

  async delete(name: RecordName): Promise<void> {
    await this.store.delete(name)
  }
}

export class RecordConflict extends Error {
  constructor() { super("TLY Pay record changed concurrently") }
}
