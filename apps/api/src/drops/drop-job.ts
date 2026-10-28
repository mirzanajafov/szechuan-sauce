import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common'
import { nextStatus } from './drop-status.ts'
import { DropsRepository } from './drops.repository.ts'

export const DROP_TICK_MS = Symbol('DROP_TICK_MS')

@Injectable()
export class DropJob implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(DropJob.name)
  private timer: NodeJS.Timeout | undefined
  private running: Promise<void> | undefined

  constructor(
    private readonly drops: DropsRepository,
    @Inject(DROP_TICK_MS) private readonly tickMs: number,
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => {
      this.running ??= this.tick()
        .catch((error: unknown) => {
          this.logger.error(`moving drops along failed: ${error instanceof Error ? error.message : String(error)}`)
        })
        .finally(() => {
          this.running = undefined
        })
    }, this.tickMs)
  }

  async onApplicationShutdown(): Promise<void> {
    clearInterval(this.timer)
    await this.running
  }

  async tick(): Promise<void> {
    for (const drop of await this.drops.lifecycleFacts()) {
      const status = nextStatus(drop)
      if (status !== drop.status) await this.drops.advance(drop.id, drop.status, status)
    }
  }
}
