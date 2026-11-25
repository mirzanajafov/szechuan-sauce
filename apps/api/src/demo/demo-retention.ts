import { Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common'
import { Periodic } from '../periodic.ts'
import { DemoDropsRepository } from './demo-drops.repository.ts'

export const keptForDays = 30
const dropsPerTick = 20
const tickMs = 60 * 60_000

@Injectable()
export class DemoRetention implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(DemoRetention.name)
  private readonly periodic: Periodic

  constructor(private readonly demoDrops: DemoDropsRepository) {
    this.periodic = new Periodic(DemoRetention.name, `forgetting demo drops settled over ${String(keptForDays)} days ago`, tickMs, () => this.tick())
  }

  onApplicationBootstrap(): void {
    this.periodic.start()
  }

  async onApplicationShutdown(): Promise<void> {
    await this.periodic.stop()
  }

  async tick(): Promise<void> {
    const forgotten = await this.demoDrops.forgetSettled(keptForDays, dropsPerTick)
    if (forgotten > 0) this.logger.log(`forgot ${String(forgotten)} demo drops settled over ${String(keptForDays)} days ago`)
  }
}
