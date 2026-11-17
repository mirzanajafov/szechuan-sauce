import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common'
import { PaymentsRepository } from '../payments/payments.repository.ts'
import { messageOf, Periodic } from '../periodic.ts'
import { Releases } from './releases.ts'
import { ReservationsRepository } from './reservations.repository.ts'
import { SweepTally, sweptLine } from './sweep-tally.ts'

export const SWEEP_TICK_MS = Symbol('SWEEP_TICK_MS')

export const sweepBatch = 500

@Injectable()
export class ExpirySweeper implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly periodic: Periodic
  private readonly tally = new SweepTally(performance.now())
  private readonly logger = new Logger(ExpirySweeper.name)

  constructor(
    private readonly reservations: ReservationsRepository,
    private readonly releases: Releases,
    private readonly payments: PaymentsRepository,
    @Inject(SWEEP_TICK_MS) tickMs: number,
  ) {
    this.periodic = new Periodic(ExpirySweeper.name, 'sweeping expired holds', tickMs, () => this.sweep())
  }

  onApplicationBootstrap(): void {
    this.periodic.start()
  }

  async onApplicationShutdown(): Promise<void> {
    await this.periodic.stop()
  }

  async sweep(): Promise<void> {
    const startedAt = performance.now()
    const failures: string[] = []
    let released = 0
    try {
      for (const dropId of await this.reservations.dropsToSweep()) released += await this.expireIn(dropId, failures)
      await this.payments.failStale().catch((error: unknown) => {
        failures.push(`stale payments (${messageOf(error)})`)
      })
    } finally {
      const now = performance.now()
      const window = this.tally.tick(now - startedAt, released, now)
      if (window) this.logger.log(sweptLine(window))
    }
    if (failures.length > 0) throw new Error(`could not sweep ${failures.join(', ')}`)
  }

  private async expireIn(dropId: number, failures: string[]): Promise<number> {
    let given = 0
    let expired = sweepBatch
    try {
      while (expired === sweepBatch) {
        expired = await this.releases.expireDue(dropId, sweepBatch)
        given += expired
      }
    } catch (error) {
      failures.push(`drop ${String(dropId)} (${messageOf(error)})`)
    }
    if (given > 0) {
      await this.reservations.announceUnitsBack(dropId).catch((error: unknown) => {
        failures.push(`announcing the units drop ${String(dropId)} got back (${messageOf(error)})`)
      })
    }
    return given
  }
}
