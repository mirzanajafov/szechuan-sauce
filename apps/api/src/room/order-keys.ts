import { createHmac } from 'node:crypto'
import type { LineOrder } from '../config.ts'
import type { ConfiguredDrop } from '../drops/drop-configs.ts'

export const byArrival = 'by arrival'

export type LineKey = number | typeof byArrival

const fractionBytes = 6

export class OrderKeys {
  constructor(
    private readonly secret: Buffer,
    private readonly order: LineOrder,
  ) {}

  lotteryFraction(dropId: number, accountId: string): number {
    const mac = createHmac('sha256', this.secret)
      .update(`order:${String(dropId)}:${accountId}`)
      .digest()
    return mac.readUIntBE(0, fractionBytes) / 2 ** (8 * fractionBytes)
  }

  keyOf(drop: Pick<ConfiguredDrop, 'id' | 'startsAt'>, accountId: string, receivedAt: number): LineKey {
    const startsAt = drop.startsAt.getTime()
    if (receivedAt >= startsAt) return 1 + Math.floor((receivedAt - startsAt) / 1000) + this.lotteryFraction(drop.id, accountId)
    return this.order === 'lottery' ? this.lotteryFraction(drop.id, accountId) : byArrival
  }
}
