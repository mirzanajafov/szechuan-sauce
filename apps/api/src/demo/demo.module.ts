import { Module } from '@nestjs/common'
import { DemoDropsRepository } from './demo-drops.repository.ts'
import { LiveSnapshots } from './live-snapshots.ts'

@Module({
  providers: [DemoDropsRepository, LiveSnapshots],
  exports: [DemoDropsRepository, LiveSnapshots],
})
export class DemoModule {}
