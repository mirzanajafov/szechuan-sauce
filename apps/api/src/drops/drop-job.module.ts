import { type DynamicModule, Module } from '@nestjs/common'
import { DROP_TICK_MS, DropJob } from './drop-job.ts'
import { DropsRepository } from './drops.repository.ts'

@Module({})
export class DropJobModule {
  static register(tickMs: number): DynamicModule {
    return {
      module: DropJobModule,
      providers: [DropsRepository, DropJob, { provide: DROP_TICK_MS, useValue: tickMs }],
    }
  }
}
