import { Inject, Injectable, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common'
import { messageOf, Periodic } from '../periodic.ts'
import { DropSlots } from '../slots/drop-slots.ts'
import { nextStatus } from './drop-status.ts'
import { DropsRepository } from './drops.repository.ts'

export const DROP_TICK_MS = Symbol('DROP_TICK_MS')

@Injectable()
export class DropJob implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly periodic: Periodic

  constructor(
    private readonly drops: DropsRepository,
    private readonly slots: DropSlots,
    @Inject(DROP_TICK_MS) tickMs: number,
  ) {
    this.periodic = new Periodic(DropJob.name, 'moving drops along', tickMs, () => this.tick())
  }

  onApplicationBootstrap(): void {
    this.periodic.start()
  }

  async onApplicationShutdown(): Promise<void> {
    await this.periodic.stop()
  }

  async tick(): Promise<void> {
    const failures: string[] = []
    for (const drop of await this.drops.lifecycleFacts()) {
      const status = nextStatus(drop)
      if (status === drop.status) continue
      const moved = await this.drops.advance(drop.id, drop.status, status).catch((error: unknown) => {
        failures.push(`move drop ${String(drop.id)} from ${drop.status} to ${status} (${messageOf(error)})`)
        return false
      })
      if (moved && status === 'ended' && drop.approach === 'redis') {
        await this.slots.markEnded(drop.id).catch((error: unknown) => {
          failures.push(`flag the end of drop ${String(drop.id)} in Redis (${messageOf(error)})`)
        })
      }
    }
    if (failures.length > 0) throw new Error(`could not ${failures.join(', ')}`)
  }
}
