import { describe, expect, it } from 'vitest'
import type { ActivitySampler } from '../src/samplers.ts'
import { runTrace, tracedSetup } from '../src/trace.ts'

const delays = { 'szechuan-lab-api-1': [{ at: '2026-12-05T17:00:01.000000000Z', p50Ms: 0.2, p99Ms: 1.5, maxMs: 3 }] }
const row = (at: number) => ({
  at,
  postgresAt: at - 2,
  backends: 3,
  oldestTransactionMs: 12,
  backendType: 'client backend',
  state: 'active',
  waitType: 'Lock',
  wait: 'transactionid',
  work: '',
})

function aSampler(ats: number[], firstRejected?: string): ActivitySampler & { stops: number } {
  return {
    stops: 0,
    samples: ats.map(row),
    failure: () => undefined,
    firstRejected: () => firstRejected,
    stop() {
      this.stops += 1
      return Promise.resolve()
    },
  }
}

describe("a run's trace", () => {
  it('starts nothing and records nothing in an untraced run', async () => {
    let read = false
    const trace = runTrace(undefined, () => {
      read = true
      return Promise.resolve(delays)
    })

    trace.start()
    expect(await trace.stop()).toBeUndefined()
    expect(await trace.record({ startedAt: 0, endedAt: 1000 })).toEqual({})
    expect(read).toBe(false)
  })

  it("records a traced run's rows, how many, the longest gap over the load, the first line it couldn't read, how it stopped and the APIs' delays", async () => {
    const sampler = aSampler([100, 200, 700], 'ERROR:  relation does not exist')
    const trace = runTrace(
      () => sampler,
      () => Promise.resolve(delays),
    )

    trace.start()
    const record = await trace.record({ startedAt: 0, endedAt: 1000 })

    expect(record).toEqual({
      activity: {
        rows: sampler.samples,
        count: 3,
        longestGapMs: 500,
        firstRejected: 'ERROR:  relation does not exist',
        sampler: 'stopped',
      },
      loopDelays: delays,
    })
    expect(sampler.stops).toBe(1)
  })

  it('records once, so a failure path after a success path keeps the first record, and says so when the run failed before the sampler started', async () => {
    const sampler = aSampler([100])
    const started = runTrace(
      () => sampler,
      () => Promise.resolve(delays),
    )
    started.start()
    expect(await started.record({ startedAt: 0, endedAt: 200 })).toBe(await started.record(undefined))
    expect(sampler.stops).toBe(1)

    const notStarted = runTrace(
      () => sampler,
      () => Promise.resolve(delays),
    )
    expect((await notStarted.record(undefined)).activity).toMatchObject({ count: 0, longestGapMs: null, sampler: 'never started' })
  })

  it("marks a traced run's setup as traced and leaves an untraced one as it was", () => {
    const setup = { approach: 'update', stock: 1000, holdSeconds: 10, sellingSeconds: 120 } as const

    expect(tracedSetup(setup, true)).toEqual({ ...setup, traced: true })
    expect(tracedSetup(setup, false)).toEqual(setup)
  })
})
