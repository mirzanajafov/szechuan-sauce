import { Injectable, Logger, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common'
import { type IntervalHistogram, monitorEventLoopDelay } from 'node:perf_hooks'
import { eventLoopDelay } from './config.ts'

export function loopDelayLine(histogram: Pick<IntervalHistogram, 'percentile' | 'max'>): string {
  const ms = (nanoseconds: number) => (nanoseconds / 1e6).toFixed(1)
  return `event loop delay over the last second: p50 ${ms(histogram.percentile(50))} ms, p99 ${ms(histogram.percentile(99))} ms, max ${ms(histogram.max)} ms`
}

@Injectable()
export class EventLoopDelayLog implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(EventLoopDelayLog.name)
  private readonly histogram = monitorEventLoopDelay({ resolution: eventLoopDelay.resolutionMs })
  private timer: NodeJS.Timeout | undefined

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
