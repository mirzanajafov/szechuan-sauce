import { type DynamicModule, Module } from '@nestjs/common'
import { DropsModule } from '../drops/drops.module.ts'
import { SlotsModule } from '../slots/slots.module.ts'
import { DEMO_TICK_MS, DemoLiveJob } from './demo-live-job.ts'
import { DemoModule } from './demo.module.ts'

@Module({})
export class DemoLiveJobModule {
  static register(tickMs: number): DynamicModule {
    return {
      module: DemoLiveJobModule,
      imports: [DemoModule, DropsModule, SlotsModule],
      providers: [DemoLiveJob, { provide: DEMO_TICK_MS, useValue: tickMs }],
    }
  }
}
