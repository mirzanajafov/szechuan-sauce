import { type DynamicModule, Module } from '@nestjs/common'
import { PaymentsModule } from '../payments/payments.module.ts'
import { ExpirySweeper, SWEEP_TICK_MS } from './expiry-sweeper.ts'
import { ReservationsModule } from './reservations.module.ts'

@Module({})
export class SweeperModule {
  static register(tickMs: number): DynamicModule {
    return {
      module: SweeperModule,
      imports: [ReservationsModule, PaymentsModule],
      providers: [ExpirySweeper, { provide: SWEEP_TICK_MS, useValue: tickMs }],
    }
  }
}
