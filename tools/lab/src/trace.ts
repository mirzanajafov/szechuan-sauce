import { longestGap } from '@szechuan/invariants'
import { eventLoopDelay } from '../../../apps/api/src/config.ts'
import type { LoopDelay } from './container-logs.ts'
import { type ActivityRow, type ActivitySampler, activitySampleEveryMs, samplerEnd, stopOutcome } from './samplers.ts'
import type { DropSettings } from './runs.ts'
import type { Timed } from './timed.ts'

export const traceSettings = {
  activitySampleEveryMs,
  eventLoopDelayResolutionMs: eventLoopDelay.resolutionMs,
  eventLoopDelayLoggedEveryMs: eventLoopDelay.loggedEveryMs,
}

export interface TraceRecord {
  activity: {
    rows: readonly ActivityRow[]
    count: number
    longestGapMs: number | null
    firstRejected: string | null
    sampler: string
  }
  loopDelays: Record<string, LoopDelay[] | string>
}

export interface RunTrace {
  start(): void
  stop(): Promise<string | undefined>
  record(load: Timed | undefined): Promise<Partial<TraceRecord>>
}

export function tracedSetup(setup: DropSettings, traced: boolean): DropSettings {
  return { ...setup, ...(traced && { traced: true as const }) }
}

export function runTrace(startSampler: (() => ActivitySampler) | undefined, readLoopDelays: () => Promise<TraceRecord['loopDelays']>): RunTrace {
  let sampler: ActivitySampler | undefined
  let stopping: Promise<string> | undefined
  let recording: Promise<Partial<TraceRecord>> | undefined
  const stop = () => (sampler ? (stopping ??= stopOutcome(sampler.stop())) : Promise.resolve(undefined))
  const record = async (load: Timed | undefined): Promise<Partial<TraceRecord>> => {
    if (!startSampler) return {}
    const stopped = await stop()
    const rows = sampler?.samples ?? []
    const sampledAt = rows.map(({ at }) => at)
    return {
      activity: {
        rows,
        count: rows.length,
        longestGapMs: load ? longestGap(sampledAt, load.startedAt, load.endedAt) : null,
        firstRejected: sampler?.firstRejected() ?? null,
        sampler: stopped === undefined ? 'never started' : samplerEnd(stopped, sampler?.failure()),
      },
      loopDelays: await readLoopDelays(),
    }
  }
  return {
    start: () => {
      if (startSampler) sampler ??= startSampler()
    },
    stop,
    record: (load) => (recording ??= record(load)),
  }
}
