import { setTimeout } from 'node:timers/promises'
import { Injectable } from '@nestjs/common'

export type Charge = 'succeeded' | 'failed'

export abstract class PaymentProvider {
  abstract charge(): Promise<Charge>
}

const medianMs = 400
const spread = 0.5
const failureRate = 0.1

@Injectable()
export class SimulatedPayments extends PaymentProvider {
  async charge(): Promise<Charge> {
    await setTimeout(medianMs * Math.exp(spread * standardNormal()))
    return Math.random() < failureRate ? 'failed' : 'succeeded'
  }
}

function standardNormal(): number {
  return Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random())
}
