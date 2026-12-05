import type { Histogram } from 'node:perf_hooks'
import { eventLoopDelay } from './config.ts'

export function loopDelayLine(histogram: Pick<Histogram, 'percentile' | 'max'>): string {
  const { loggedEveryMs, resolutionMs } = eventLoopDelay
  const pastTimer = (nanoseconds: number) => Math.max(0, nanoseconds / 1e6 - resolutionMs).toFixed(1)
  return `event loop delay over ${String(loggedEveryMs)} ms past its ${String(resolutionMs)} ms timer: p50 ${pastTimer(histogram.percentile(50))} ms, p99 ${pastTimer(histogram.percentile(99))} ms, max ${pastTimer(histogram.max)} ms`
}
