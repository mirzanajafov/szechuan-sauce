import { type DynamicModule, Module } from '@nestjs/common'
import { SlotsModule } from '../slots/slots.module.ts'
import { DROP_TICK_MS, DropJob } from './drop-job.ts'
import { DropsModule } from './drops.module.ts'

@Module({})
export class DropJobModule {
  static register(tickMs: number): DynamicModule {
    return {
      module: DropJobModule,
      imports: [DropsModule, SlotsModule],
      providers: [DropJob, { provide: DROP_TICK_MS, useValue: tickMs }],
    }
  }
}
