import type pg from 'pg'
import type { Database } from '../database/database.ts'
import { messageOf } from '../periodic.ts'

export type DropKeeper<State> = State & { readonly client: pg.Client; owner: boolean; lost: boolean }

export interface Keeping<State> {
  name: string
  channel: string
  fresh(): State
  notified(keeper: DropKeeper<State>): void
}

export class DropKeepers<State extends object> {
  private readonly keepers = new Map<number, DropKeeper<State>>()

  constructor(
    private readonly db: Database,
    private readonly keeping: Keeping<State>,
  ) {}

  async keepOnly(dropIds: ReadonlySet<number>): Promise<void> {
    for (const dropId of this.keepers.keys()) if (!dropIds.has(dropId)) await this.letGo(dropId)
  }

  async keep(dropId: number, work: (keeper: DropKeeper<State>) => Promise<void>): Promise<string | undefined> {
    try {
      const keeper = await this.keeperOf(dropId)
      if (keeper.owner) await work(keeper)
      return undefined
    } catch (error) {
      const keeper = this.keepers.get(dropId)
      if (!keeper || keeper.lost) await this.letGo(dropId)
      return `drop ${String(dropId)} (${messageOf(error)})`
    }
  }

  async letGoAll(): Promise<void> {
    await Promise.all([...this.keepers.keys()].map((dropId) => this.letGo(dropId)))
  }

  private async keeperOf(dropId: number): Promise<DropKeeper<State>> {
    let keeper = this.keepers.get(dropId)
    if (keeper?.lost) {
      if (keeper.owner) throw new Error('the connection holding its lock ended')
      await this.letGo(dropId)
      keeper = undefined
    }
    keeper ??= await this.open(dropId)
    if (!keeper.owner) keeper.owner = await this.lock(keeper.client, dropId)
    return keeper
  }

  private async open(dropId: number): Promise<DropKeeper<State>> {
    const client = await this.db.connectAlone(`${this.keeping.name} ${String(dropId)}`)
    const keeper: DropKeeper<State> = { ...this.keeping.fresh(), client, owner: false, lost: false }
    const lose = () => {
      keeper.lost = true
    }
    client.on('error', lose)
    client.on('end', lose)
    client.on('notification', (message) => {
      if (message.payload === String(dropId)) this.keeping.notified(keeper)
    })
    try {
      await client.query(`LISTEN ${this.keeping.channel}`)
    } catch (error) {
      await client.end().catch(() => undefined)
      throw error
    }
    this.keepers.set(dropId, keeper)
    return keeper
  }

  private async lock(client: pg.Client, dropId: number): Promise<boolean> {
    const { rows } = await client.query<{ locked: boolean }>("SELECT pg_try_advisory_lock(hashtextextended($1::text || ' ' || $2::bigint, 0)) AS locked", [
      this.keeping.name,
      dropId,
    ])
    return rows[0]?.locked === true
  }

  private async letGo(dropId: number): Promise<void> {
    const keeper = this.keepers.get(dropId)
    if (!keeper) return
    this.keepers.delete(dropId)
    keeper.lost = true
    await keeper.client.end().catch(() => undefined)
  }
}
