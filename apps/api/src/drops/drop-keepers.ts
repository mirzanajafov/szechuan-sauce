import { hostname } from 'node:os'
import type pg from 'pg'
import type { Database } from '../database/database.ts'
import { messageOf } from '../periodic.ts'

interface Hold {
  readonly client: pg.Client
  owner: boolean
  lost: boolean
}

export type DropKeeper<State> = State & Readonly<Hold>

type Kept<State> = State & Hold

export interface Keeping<State> {
  lock: string
  fresh(): State
  notifications?: { channel: string; notified(keeper: DropKeeper<State>): void }
}

const lockEnded = 'the connection holding its lock ended'
const host = hostname()

export function keeperName(lock: string, dropId: number): string {
  return `${lock} ${String(dropId)} ${host}`
}

export async function whileHeld<T>(keeper: Readonly<Pick<Hold, 'lost'>>, work: () => Promise<T>): Promise<T> {
  if (keeper.lost) throw new Error(lockEnded)
  return work()
}

export class DropKeepers<State> {
  private readonly keepers = new Map<number, Kept<State>>()

  constructor(
    private readonly db: Database,
    private readonly keeping: Keeping<State>,
  ) {}

  async keepOnly(dropIds: ReadonlySet<number>): Promise<void> {
    await Promise.all([...this.keepers.keys()].filter((dropId) => !dropIds.has(dropId)).map((dropId) => this.letGo(dropId)))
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

  each(visit: (keeper: DropKeeper<State>) => void): void {
    for (const keeper of this.keepers.values()) visit(keeper)
  }

  holds(dropId: number): boolean {
    return this.keepers.get(dropId)?.owner === true
  }

  async letGoAll(): Promise<void> {
    await Promise.all([...this.keepers.keys()].map((dropId) => this.letGo(dropId)))
  }

  private async keeperOf(dropId: number): Promise<Kept<State>> {
    let keeper = this.keepers.get(dropId)
    if (keeper?.lost) {
      if (keeper.owner) throw new Error(lockEnded)
      await this.letGo(dropId)
      keeper = undefined
    }
    keeper ??= await this.open(dropId)
    if (!keeper.owner) keeper.owner = await this.lock(keeper.client, dropId)
    return keeper
  }

  private async open(dropId: number): Promise<Kept<State>> {
    const client = await this.db.connectAlone(keeperName(this.keeping.lock, dropId))
    const keeper: Kept<State> = { ...this.keeping.fresh(), client, owner: false, lost: false }
    const lose = () => {
      keeper.lost = true
    }
    client.on('error', lose)
    client.on('end', lose)
    const { notifications } = this.keeping
    if (notifications) {
      client.on('notification', (message) => {
        if (message.payload === String(dropId)) notifications.notified(keeper)
      })
      try {
        await client.query(`LISTEN ${client.escapeIdentifier(notifications.channel)}`)
      } catch (error) {
        await client.end().catch(() => undefined)
        throw error
      }
    }
    this.keepers.set(dropId, keeper)
    return keeper
  }

  private async lock(client: pg.Client, dropId: number): Promise<boolean> {
    const { rows } = await client.query<{ locked: boolean }>("SELECT pg_try_advisory_lock(hashtextextended($1::text || ' ' || $2::bigint, 0)) AS locked", [
      this.keeping.lock,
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
