import { Logger } from '@nestjs/common'
import type { TickFailedPhrase, TickRecoveredPhrase } from '@szechuan/contracts'

const failedPhrase: TickFailedPhrase = 'failed, and the same failure is retried quietly:'
const recoveredPhrase: TickRecoveredPhrase = 'works again'

export class Periodic {
  private readonly logger: Logger
  private timer: NodeJS.Timeout | undefined
  private running: Promise<void> | undefined
  private lastFailure: string | undefined

  constructor(
    context: string,
    private readonly task: string,
    private readonly intervalMs: number,
    private readonly work: () => Promise<void>,
  ) {
    this.logger = new Logger(context)
  }

  start(): void {
    this.timer = setInterval(() => {
      this.running ??= this.step().finally(() => {
        this.running = undefined
      })
    }, this.intervalMs)
  }

  async step(): Promise<void> {
    try {
      await this.work()
      if (this.lastFailure !== undefined) this.logger.log(`${this.task} ${recoveredPhrase}`)
      this.lastFailure = undefined
    } catch (error) {
      const failure = messageOf(error)
      if (failure !== this.lastFailure) this.logger.error(`${this.task} ${failedPhrase} ${failure}`)
      this.lastFailure = failure
    }
  }

  async stop(): Promise<void> {
    clearInterval(this.timer)
    await this.running
  }
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
