import { createHmac } from 'node:crypto'
import type { LineOrder } from '../config.ts'
import type { ConfiguredDrop } from '../drops/drop-configs.ts'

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

  keyOf(drop: Pick<ConfiguredDrop, 'id' | 'opensAt' | 'startsAt'>, accountId: string, receivedAt: number): number {
    const startsAt = drop.startsAt.getTime()
    if (receivedAt >= startsAt) return 1 + Math.floor((receivedAt - startsAt) / 1000) + this.lotteryFraction(drop.id, accountId)
    if (this.order === 'lottery') return this.lotteryFraction(drop.id, accountId)
    const opensAt = drop.opensAt.getTime()
    return (receivedAt - opensAt) / (startsAt - opensAt)
  }
}
