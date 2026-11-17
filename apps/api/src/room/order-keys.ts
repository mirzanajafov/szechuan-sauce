import { createHmac } from 'node:crypto'

const fractionBytes = 6

export class OrderKeys {
  constructor(private readonly secret: Buffer) {}

  lotteryFraction(dropId: number, accountId: string): number {
    const mac = createHmac('sha256', this.secret)
      .update(`order:${String(dropId)}:${accountId}`)
      .digest()
    return mac.readUIntBE(0, fractionBytes) / 2 ** (8 * fractionBytes)
  }

  keyOf(dropId: number, accountId: string, startsAt: number, receivedAt: number): number {
    const fraction = this.lotteryFraction(dropId, accountId)
    return receivedAt < startsAt ? fraction : 1 + Math.floor((receivedAt - startsAt) / 1000) + fraction
  }
}
