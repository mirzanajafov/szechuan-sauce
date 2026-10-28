import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common'
import { nextStatus } from './drop-status.ts'
import { DropsRepository } from './drops.repository.ts'

export const DROP_TICK_MS = Symbol('DROP_TICK_MS')

@Injectable()
export class DropJob implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(DropJob.name)
  private timer: NodeJS.Timeout | undefined
  private running: Promise<void> | undefined
  private lastFailure: string | undefined

  constructor(
    private readonly drops: DropsRepository,
    @Inject(DROP_TICK_MS) private readonly tickMs: number,
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => {
      this.running ??= this.step().finally(() => {
        this.running = undefined
      })
    }, this.tickMs)
  }

  async step(): Promise<void> {
    try {
      await this.tick()
      if (this.lastFailure !== undefined) this.logger.log('moving drops along works again')
      this.lastFailure = undefined
    } catch (error) {
      const failure = describe(error)
      if (failure !== this.lastFailure) this.logger.error(`moving drops along failed, and the same failure is retried quietly: ${failure}`)
      this.lastFailure = failure
    }
  }

  async onApplicationShutdown(): Promise<void> {
    clearInterval(this.timer)
    await this.running
  }

  async tick(): Promise<void> {
    const failures: string[] = []
    for (const drop of await this.drops.lifecycleFacts()) {
      const status = nextStatus(drop)
      if (status === drop.status) continue
      try {
        await this.drops.advance(drop.id, drop.status, status)
      } catch (error) {
        failures.push(`drop ${String(drop.id)} from ${drop.status} to ${status} (${describe(error)})`)
      }
    }
    if (failures.length > 0) throw new Error(`could not move ${failures.join(', ')}`)
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
