import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common'
import { nextStatus } from './drop-status.ts'
import { DropsRepository } from './drops.repository.ts'

export const DROP_TICK_MS = Symbol('DROP_TICK_MS')

@Injectable()
export class DropJob implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(DropJob.name)
  private timer: NodeJS.Timeout | undefined
  private running: Promise<void> | undefined
  private failing = false

  constructor(
    private readonly drops: DropsRepository,
    @Inject(DROP_TICK_MS) private readonly tickMs: number,
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => {
      this.running ??= this.tick()
        .then(() => {
          if (this.failing) this.logger.log('reading the drops works again')
          this.failing = false
        })
        .catch((error: unknown) => {
          if (!this.failing) this.logger.error(`reading the drops to move along failed, and will be retried quietly: ${describe(error)}`)
          this.failing = true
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
      if (status === drop.status) continue
      try {
        await this.drops.advance(drop.id, drop.status, status)
      } catch (error) {
        this.logger.error(`moving drop ${String(drop.id)} from ${drop.status} to ${status} failed: ${describe(error)}`)
      }
    }
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
