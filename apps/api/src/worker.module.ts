import { type DynamicModule, Module } from '@nestjs/common'
import type { WorkerConfig } from './config.ts'
import { DatabaseModule } from './database/database.module.ts'
import { DemoLiveJobModule } from './demo/demo-live-job.module.ts'
import { DemoRetentionModule } from './demo/demo-retention.module.ts'
import { DropJobModule } from './drops/drop-job.module.ts'
import { HealthModule } from './health/health.module.ts'
import { QueueConsumerModule } from './queue/queue-consumer.module.ts'
import { RedisModule } from './redis/redis.module.ts'
import { SweeperModule } from './reservations/sweeper.module.ts'
import { RoomAdmissionsModule } from './room/room-admissions.module.ts'
import { SlotReconcilerModule } from './slots/slot-reconciler.module.ts'

@Module({})
export class WorkerModule {
  static register(config: WorkerConfig): DynamicModule {
    return {
      module: WorkerModule,
      imports: [
        HealthModule,
        DatabaseModule.register(config.database),
        RedisModule.register(config.redisUrl),
        DropJobModule.register(config.dropTickMs),
        SweeperModule.register(config.sweepTickMs),
        SlotReconcilerModule.register(config.reconcileTickMs),
        QueueConsumerModule.register(config.queueTickMs, config.queueIdleMs),
        RoomAdmissionsModule.register(config.roomTickMs),
        ...(config.demo ? [DemoLiveJobModule.register(config.demo.tickMs), DemoRetentionModule] : []),
      ],
    }
  }
}
