import { type DynamicModule, Module } from '@nestjs/common'
import { DropsModule } from '../drops/drops.module.ts'
import { RECONCILE_TICK_MS, SlotReconciler } from './slot-reconciler.ts'
import { SlotsModule } from './slots.module.ts'

@Module({})
export class SlotReconcilerModule {
  static register(tickMs: number): DynamicModule {
    return {
      module: SlotReconcilerModule,
      imports: [DropsModule, SlotsModule],
      providers: [SlotReconciler, { provide: RECONCILE_TICK_MS, useValue: tickMs }],
    }
  }
}
