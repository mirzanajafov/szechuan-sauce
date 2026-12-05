import { ConsoleLogger, Logger } from '@nestjs/common'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { parseLoopDelays } from '../../../tools/lab/src/container-logs.ts'
import { EventLoopDelayLog, loopDelayLine } from '../src/event-loop-delay.ts'

describe("the API's event loop delay log", () => {
  it("gives the last second's median, 99th percentile and longest delay in ms, from the histogram's nanoseconds", () => {
    const histogram = { percentile: (percent: number) => (percent === 50 ? 10_160_000 : 31_480_000), max: 48_000_000 }

    expect(loopDelayLine(histogram)).toBe('event loop delay over the last second: p50 10.2 ms, p99 31.5 ms, max 48.0 ms')
  })

  it('logs one line a second until the API shuts down, each one the lab reads back from the container', () => {
    vi.useFakeTimers()
    vi.stubEnv('NO_COLOR', '1')
    const lines: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString()
      for (const line of text.split('\n').filter(Boolean)) lines.push(`2026-12-05T17:00:0${String(lines.length + 1)}.000000001Z ${line}`)
      return true
    })
    onTestFinished(() => {
      vi.useRealTimers()
      vi.restoreAllMocks()
      vi.unstubAllEnvs()
      Logger.overrideLogger(false)
    })
    Logger.overrideLogger(new ConsoleLogger())
    const log = new EventLoopDelayLog()

    log.onModuleInit()
    vi.advanceTimersByTime(3000)
    log.onApplicationShutdown()
    vi.advanceTimersByTime(3000)

    expect(parseLoopDelays(lines).map(({ at }) => at)).toEqual([
      '2026-12-05T17:00:01.000000001Z',
      '2026-12-05T17:00:02.000000001Z',
      '2026-12-05T17:00:03.000000001Z',
    ])
  })
})
