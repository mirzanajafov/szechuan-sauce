import { type DynamicModule, Module } from '@nestjs/common'
import { DropsModule } from '../drops/drops.module.ts'
import { OutstandingModule } from '../room/outstanding.module.ts'
import { QUEUE_IDLE_MS, QUEUE_TICK_MS, QueueConsumer } from './queue-consumer.ts'
import { QueueRepository } from './queue.repository.ts'

@Module({})
export class QueueConsumerModule {
  static register(tickMs: number, idleMs: number): DynamicModule {
    return {
      module: QueueConsumerModule,
      imports: [DropsModule, OutstandingModule],
      providers: [QueueConsumer, QueueRepository, { provide: QUEUE_TICK_MS, useValue: tickMs }, { provide: QUEUE_IDLE_MS, useValue: idleMs }],
    }
  }
}
