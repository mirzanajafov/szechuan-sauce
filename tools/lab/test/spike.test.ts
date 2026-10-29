import { describe, expect, it } from 'vitest'
import { parseFsync, parseLatencyLog, parseRedisRoundTrip, parseThroughput } from '../src/spike/measures.ts'
import { decide, firstToLast, generatorCapacity, quietDuring, spread, sustained, turboOff } from '../src/spike/report.ts'

const fsyncOutput = `2 seconds per test
O_DIRECT supported on this platform for open_datasync and open_sync.

Compare file sync methods using one 8kB write:
(in "wal_sync_method" preference order, except fdatasync is Linux's default)
        open_datasync                       530.100 ops/sec    1886 usecs/op
        fdatasync                           525.855 ops/sec    1902 usecs/op
        fsync                               480.000 ops/sec    2083 usecs/op

Compare file sync methods using two 8kB writes:
        fdatasync                           400.000 ops/sec    2500 usecs/op
`

const aStep = (rate: number, worstScheduleLagP99Ms: number, failures = 0) => ({ vcpus: 1, rate, worstScheduleLagP99Ms, worstDispatchP50Ms: 0.4, failures })

describe('reading the spike tools', () => {
  it('takes the fdatasync result for one 8kB write, the method Postgres uses on Linux', () => {
    expect(parseFsync(fsyncOutput)).toEqual({ opsPerSecond: 525.855, usecsPerOp: 1902 })
  })

  it('takes pgbench throughput without the initial connection time', () => {
    const output = 'latency average = 15.8 ms\ninitial connection time = 18.165 ms\ntps = 505.938537 (without initial connection time)\n'

    expect(parseThroughput(output)).toBe(505.938537)
  })

  it('reads latencies from the third column of a pgbench log, in microseconds', () => {
    const log = ['0 1 1900 0 1793283750 36455 12', '1 1 2100 0 1793283750 36847 8', '0 2 2000 0 1793283750 37171 3'].join('\n')

    expect(parseLatencyLog(`${log}\n`)).toEqual({ count: 3, p50Ms: 2, p99Ms: 2.1 })
  })

  it('takes the mean round trip of one redis-benchmark client from its rate, because its percentiles are histogram buckets', () => {
    const csv = [
      '"test","rps","avg_latency_ms","min_latency_ms","p50_latency_ms","p95_latency_ms","p99_latency_ms","max_latency_ms"',
      '"EVAL return 1 0","22727.27","0.041","0.024","0.039","0.063","0.095","0.311"',
    ].join('\n')

    expect(parseRedisRoundTrip(csv)).toBeCloseTo(0.044)
  })

  it('refuses output that holds no result instead of reporting zero', () => {
    expect(() => parseFsync('')).toThrow()
    expect(() => parseThroughput('connection refused')).toThrow()
    expect(() => parseLatencyLog('SELECT 1;\n')).toThrow()
    expect(() => parseRedisRoundTrip('"test","p50_latency_ms"\n"PING","0.047"')).toThrow()
  })
})

describe('the spike report', () => {
  it('measures spread as the range over the median', () => {
    expect(spread([100, 95, 105, 98, 102])).toBeCloseTo(0.1)
  })

  it('takes the median of an even number of repetitions halfway between the middle two', () => {
    expect(spread([100, 104, 106, 110])).toBeCloseTo(10 / 105)
  })

  it('reads drift as the last three repetitions against the first three', () => {
    expect(firstToLast([100, 100, 100, 95, 92, 90, 90, 90])).toBeCloseTo(-0.1)
  })

  it('reads no drift from too few repetitions to keep the first three apart from the last three', () => {
    expect(firstToLast([100, 120, 140, 160, 180])).toBeNull()
  })

  it('keeps the laptop when both deciding numbers spread under 10%, asks for turbo off otherwise, and stops when turbo is already off', () => {
    expect(decide({ throughputSpread: 0.04, openLoopP50Spread: 0.09, cellsBehind: 0 }, false)).toBe('laptop')
    expect(decide({ throughputSpread: 0.04, openLoopP50Spread: 0.12, cellsBehind: 0 }, false)).toBe('turbo_off')
    expect(decide({ throughputSpread: 0.11, openLoopP50Spread: 0.02, cellsBehind: 0 }, true)).toBe('stop_and_report')
  })

  it('does not keep the laptop when an open-loop cell fell behind its schedule, because its latencies miss the slowest transactions', () => {
    expect(decide({ throughputSpread: 0.04, openLoopP50Spread: 0.09, cellsBehind: 1 }, false)).toBe('turbo_off')
  })

  it('counts turbo as off only when both core classes are held below 100%', () => {
    expect(turboOff({ maxProcessorState: 99, maxProcessorStateClass1: 99 })).toBe(true)
    expect(turboOff({ maxProcessorState: 99, maxProcessorStateClass1: 100 })).toBe(false)
    expect(turboOff({ maxProcessorState: 100, maxProcessorStateClass1: 99 })).toBe(false)
  })

  it('counts a generator rate as sustained only when every repetition kept p99 lag under 20 ms without a failure', () => {
    const capacity = generatorCapacity([
      [aStep(2500, 3), aStep(5000, 15), aStep(7500, 40)],
      [aStep(2500, 4), aStep(5000, 18, 2), aStep(7500, 30)],
      [aStep(2500, 3), aStep(5000, 12), aStep(7500, 19)],
    ])

    expect(capacity.map((step) => [step.rate, step.passed, step.of, step.medianWorstScheduleLagP99Ms])).toEqual([
      [2500, 3, 3, 3],
      [5000, 2, 3, 15],
      [7500, 1, 3, 30],
    ])
    expect(sustained(capacity)).toEqual([{ vcpus: 1, rate: 2500 }])
  })

  it('sustains no rate above one that failed, even when a higher rate passed', () => {
    const capacity = generatorCapacity([
      [aStep(2500, 25), aStep(5000, 15)],
      [aStep(2500, 3), aStep(5000, 12)],
    ])

    expect(sustained(capacity)).toEqual([{ vcpus: 1, rate: null }])
  })

  it('summarizes only the samples whose whole interval lies inside a window', () => {
    const windows = [10, 20, 30].map((at) => ({ at, processorPerformance: at * 3, outsideVmPercent: at / 10 }))
    const vm = [10, 20, 30].map((at) => ({ at, othersCores: at / 100, othersIoMBps: 0, cpuSome: 0, ioSome: at }))

    const quiet = quietDuring(windows, vm, { startedAt: 15, endedAt: 30 }, 5)

    expect(quiet).toMatchObject({
      windowsSamples: 2,
      vmSamples: 2,
      processorPerformanceMean: 75,
      processorPerformanceMin: 60,
      outsideVmMaxPercent: 3,
      othersCoresMax: 0.3,
      ioSomeMax: 30,
    })
  })

  it('refuses a window that either sampler recorded nothing in, instead of reporting it as quiet', () => {
    const windows = [{ at: 10, processorPerformance: 100, outsideVmPercent: 1 }]
    const vm = [{ at: 10, othersCores: 0.1, othersIoMBps: 0, cpuSome: 0, ioSome: 0 }]

    expect(() => quietDuring(windows, [], { startedAt: 0, endedAt: 20 }, 5)).toThrow()
    expect(() => quietDuring([], vm, { startedAt: 0, endedAt: 20 }, 5)).toThrow()
  })
})
