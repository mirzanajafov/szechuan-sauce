import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common'
import { PaymentsRepository } from '../payments/payments.repository.ts'
import { messageOf, Periodic } from '../periodic.ts'
import { Releases } from './releases.ts'
import { ReservationsRepository } from './reservations.repository.ts'

export const SWEEP_TICK_MS = Symbol('SWEEP_TICK_MS')

export const sweepBatch = 500

export function sweptLine(released: number, wallMs: number): string {
  return `swept ${String(released)} expired holds in ${wallMs.toFixed(2)} ms`
}

@Injectable()
export class ExpirySweeper implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly periodic: Periodic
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
    const failures: string[] = []
    let released = 0
    let wallMs = 0
    for (const dropId of await this.reservations.dropsToSweep()) {
      let given = 0
      try {
        let expired = sweepBatch
        while (expired === sweepBatch) {
          const startedAt = performance.now()
          expired = await this.releases.expireDue(dropId, sweepBatch)
          wallMs += performance.now() - startedAt
          given += expired
        }
      } catch (error) {
        failures.push(`drop ${String(dropId)} (${messageOf(error)})`)
      }
      released += given
      if (given > 0) {
        await this.reservations.announceUnitsBack(dropId).catch((error: unknown) => {
          failures.push(`announcing the units drop ${String(dropId)} got back (${messageOf(error)})`)
        })
      }
    }
    if (released > 0) this.logger.log(sweptLine(released, wallMs))
    try {
      await this.payments.failStale()
    } catch (error) {
      failures.push(`stale payments (${messageOf(error)})`)
    }
    if (failures.length > 0) throw new Error(`could not sweep ${failures.join(', ')}`)
  }
}
