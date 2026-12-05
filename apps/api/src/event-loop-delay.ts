import { Logger, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { eventLoopDelay } from './config.ts'
import { loopDelayLine } from './event-loop-delay-line.ts'

type DelayHistogram = Pick<ReturnType<typeof monitorEventLoopDelay>, 'enable' | 'disable' | 'reset' | 'percentile' | 'max'>

export class EventLoopDelayLog implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(EventLoopDelayLog.name)
  private timer: NodeJS.Timeout | undefined

  constructor(private readonly histogram: DelayHistogram) {}

  onModuleInit(): void {
    this.histogram.enable()
    this.timer = setInterval(() => {
      this.logger.log(loopDelayLine(this.histogram))
      this.histogram.reset()
    }, eventLoopDelay.loggedEveryMs)
  }

  onApplicationShutdown(): void {
    clearInterval(this.timer)
    this.histogram.disable()
  }
}

export const eventLoopDelayLog = {
  provide: EventLoopDelayLog,
  useFactory: () => new EventLoopDelayLog(monitorEventLoopDelay({ resolution: eventLoopDelay.resolutionMs })),
}
