import { Inject, Injectable, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common'
import { PaymentsRepository } from '../payments/payments.repository.ts'
import { Periodic } from '../periodic.ts'
import { ReservationsRepository } from './reservations.repository.ts'

export const SWEEP_TICK_MS = Symbol('SWEEP_TICK_MS')

export const sweepBatch = 500

@Injectable()
export class ExpirySweeper implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly periodic: Periodic

  constructor(
    private readonly reservations: ReservationsRepository,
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
    for (const dropId of await this.reservations.dropsToSweep()) {
      let expired = sweepBatch
      while (expired === sweepBatch) expired = await this.reservations.expireDue(dropId, sweepBatch)
    }
    await this.payments.failStale()
  }
}
