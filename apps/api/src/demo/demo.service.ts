import { Inject, Injectable } from '@nestjs/common'
import type { DemoCurrent, DemoDrop, DemoStartAnswer } from '@szechuan/contracts'
import { RateLimits } from '../limits/rate-limits.ts'
import { type DemoChoice, type DemoDropRecord, DemoDropsRepository } from './demo-drops.repository.ts'
import { LiveSnapshots } from './live-snapshots.ts'

export const DEMO_ADMISSION_RATE = Symbol('DEMO_ADMISSION_RATE')

type Refusal = Extract<DemoStartAnswer, { outcome: 'running' | 'cooling_down' }>

@Injectable()
export class DemoService {
  constructor(
    private readonly drops: DemoDropsRepository,
    private readonly snapshots: LiveSnapshots,
    private readonly limits: RateLimits,
    @Inject(DEMO_ADMISSION_RATE) private readonly admissionRate: number,
  ) {}

  async start(choice: DemoChoice, address: string): Promise<DemoStartAnswer> {
    const pressing = await this.limits.demoAttempt(address)
    if (pressing) return pressing
    const refused = await this.refusal()
    if (refused) return refused
    const insert = await this.drops.start(choice, this.admissionRate, () => this.limits.demoStart(address))
    if (insert.kind === 'inserted') return { outcome: 'started', drop: view(insert.drop) }
    if (insert.kind === 'limited') return insert.limited
    const lostTo = await this.refusal()
    if (!lostTo) throw new Error('a demo start lost a race, but no demo drop stands in its way')
    return lostTo
  }

  async current(): Promise<DemoCurrent | undefined> {
    const drop = await this.drops.latest()
    return drop && { drop: view(drop), ...(await this.snapshots.read(drop.id)) }
  }

  private async refusal(): Promise<Refusal | undefined> {
    const latest = await this.drops.latest()
    if (!latest) return undefined
    if (latest.status !== 'settled') return { outcome: 'running', drop: view(latest) }
    return latest.coolingDownMs > 0 ? { outcome: 'cooling_down', retryAfterMs: latest.coolingDownMs } : undefined
  }
}

function view(drop: DemoDropRecord): DemoDrop {
  return {
    id: drop.id,
    approach: drop.approach,
    room: drop.room,
    stock: drop.stock,
    status: drop.status,
    startsAt: drop.startsAt.toISOString(),
    endsAt: drop.endsAt.toISOString(),
  }
}
