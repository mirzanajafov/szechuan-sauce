import { Logger } from '@nestjs/common'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { AppModule } from '../src/app.module.ts'
import { eventLoopDelay } from '../src/config.ts'
import { loopDelayLine } from '../src/event-loop-delay-line.ts'
import { EventLoopDelayLog, eventLoopDelayLog } from '../src/event-loop-delay.ts'
import { apiConfig } from './support/builders.ts'

const ms = 1e6

function aHistogram(p50Ms: number, p99Ms: number, maxMs: number) {
  return {
    enabled: false,
    resets: 0,
    enable() {
      this.enabled = true
      return true
    },
    disable() {
      this.enabled = false
      return true
    },
    reset() {
      this.resets += 1
    },
    percentile: (percent: number) => (percent === 50 ? p50Ms : p99Ms) * ms,
    max: maxMs * ms,
  }
}

describe("the API's event loop delay log", () => {
  it('gives the median, 99th percentile and longest delay past the timer that measures them, over the interval it logs', () => {
    const { resolutionMs, loggedEveryMs } = eventLoopDelay

    expect(loopDelayLine(aHistogram(resolutionMs + 0.16, resolutionMs + 21.48, resolutionMs + 38))).toBe(
      `event loop delay over ${String(loggedEveryMs)} ms past its ${String(resolutionMs)} ms timer: p50 0.2 ms, p99 21.5 ms, max 38.0 ms`,
    )
    expect(loopDelayLine(aHistogram(0, 0, 0))).toContain('p50 0.0 ms, p99 0.0 ms, max 0.0 ms')
  })

  it('logs one line each interval and starts the next interval afresh, until the API shuts down and the histogram stops', () => {
    vi.useFakeTimers()
    const logged = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
    onTestFinished(() => {
      vi.useRealTimers()
      vi.restoreAllMocks()
    })
    const histogram = aHistogram(10.5, 12, 14)
    const log = new EventLoopDelayLog(histogram)

    log.onModuleInit()
    expect(histogram.enabled).toBe(true)
    vi.advanceTimersByTime(3 * eventLoopDelay.loggedEveryMs)
    log.onApplicationShutdown()
    vi.advanceTimersByTime(3 * eventLoopDelay.loggedEveryMs)

    expect(logged).toHaveBeenCalledTimes(3)
    expect(histogram.resets).toBe(3)
    expect(histogram.enabled).toBe(false)
  })

  it('is part of the API only when EVENT_LOOP_LOG is on', () => {
    expect(AppModule.register(apiConfig()).providers).not.toContain(eventLoopDelayLog)
    expect(AppModule.register({ ...apiConfig(), eventLoopLog: true }).providers).toContain(eventLoopDelayLog)
  })
})
