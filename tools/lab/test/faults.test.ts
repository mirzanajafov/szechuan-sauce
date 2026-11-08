import { describe, expect, it } from 'vitest'
import { faultProblems, killsOf, unexplainedStarts } from '../src/faults.ts'
import { aDowntime, aFaultLog, aLinkChange, aProbe, aSlowdown } from './builders.ts'

describe('the kills of a fault', () => {
  it('kill the first API at start + 0.3 s', () => {
    expect(killsOf('api-killed', 'update')).toEqual([{ afterStartMs: 300, victim: { kind: 'container', name: 'szechuan-lab-api-1' } }])
  })

  it("kill whichever worker holds the drop's lock under redis and queue, at start + 1 s and + 12 s, since which one holds it is a race at the start", () => {
    for (const approach of ['redis', 'queue'] as const) {
      expect(killsOf('worker-killed', approach)).toEqual([
        { afterStartMs: 1000, victim: { kind: 'lock holder' } },
        { afterStartMs: 12_000, victim: { kind: 'lock holder' } },
      ])
    }
  })

  it('kill worker 1 and then worker 2 under the counter approaches, where both workers run the drop job and the sweeper without a lock', () => {
    for (const approach of ['update', 'for_update', 'optimistic'] as const) {
      expect(killsOf('worker-killed', approach)).toEqual([
        { afterStartMs: 1000, victim: { kind: 'container', name: 'szechuan-lab-worker-1' } },
        { afterStartMs: 12_000, victim: { kind: 'container', name: 'szechuan-lab-worker-2' } },
      ])
    }
  })
})

describe("a fault run's log", () => {
  it('leaves the run usable when every kill and start landed within 100 ms of its schedule', () => {
    expect(faultProblems(aFaultLog({ downtimes: [aDowntime({ killedAt: 1100, startedAt: 5900 })] }))).toEqual([])
  })

  it('makes the run unusable when a kill or a start landed more than 100 ms off its schedule, early or late', () => {
    const log = aFaultLog({ downtimes: [aDowntime({ killedAt: 1150, startedAt: 5880 })] })

    expect(faultProblems(log)).toEqual([
      'the kill of szechuan-lab-worker-1 landed 150 ms late, more than 100 ms off its schedule',
      'the start of szechuan-lab-worker-1 landed 120 ms early, more than 100 ms off its schedule',
    ])
  })

  it('explains the starts during a run that the injector made, and no other', () => {
    const log = aFaultLog({ downtimes: [aDowntime({ container: 'szechuan-lab-worker-1', startedAt: 6040 })] })
    const running = (name: string, startedAt: number) => ({ name, running: true, oomKilled: false, startedAt, restartCount: 0 })
    const states = [running('szechuan-lab-postgres', 10), running('szechuan-lab-worker-1', 6040), running('szechuan-lab-api-2', 3000)]

    expect(unexplainedStarts(states, 100, log)).toEqual([
      'szechuan-lab-api-2 started at 1970-01-01T00:00:03.000Z, during the run and not by the fault injector',
    ])
    expect(unexplainedStarts([running('szechuan-lab-worker-1', 7000)], 100, log)).toHaveLength(1)
    expect(unexplainedStarts([running('szechuan-lab-worker-1', 6040)], 100, undefined)).toHaveLength(1)
  })

  it('explains a start the injector made but could not read the time of only while its start call could have been answering, and judges only the times it read', () => {
    const log = aFaultLog({ downtimes: [aDowntime({ killedAt: null, startScheduledAt: 6000, startedAt: null })], failure: 'Error: Docker did not answer' })
    const workerStartedAt = (startedAt: number) => [{ name: 'szechuan-lab-worker-1', running: true, oomKilled: false, startedAt, restartCount: 0 }]

    expect(unexplainedStarts(workerStartedAt(6100), 100, log)).toEqual([])
    expect(unexplainedStarts(workerStartedAt(5950), 100, log)).toEqual([])
    expect(unexplainedStarts(workerStartedAt(30_000), 100, log)).toHaveLength(1)
    expect(faultProblems(log)).toEqual(['the fault injector failed: Error: Docker did not answer'])
  })

  it('calls any restart by Docker unexplained by its restart count, even one that started the container before the run', () => {
    const log = aFaultLog({ downtimes: [aDowntime({ container: 'szechuan-lab-worker-1', startedAt: 6040 })] })

    expect(unexplainedStarts([{ name: 'szechuan-lab-api-2', running: true, oomKilled: false, startedAt: 50, restartCount: 1 }], 100, log)).toEqual([
      'szechuan-lab-api-2 has a Docker restart count of 1, so Docker restarted it, not the fault injector',
    ])
  })

  it('makes the run unusable when the injector failed, and says why', () => {
    const log = aFaultLog({ downtimes: [], failure: 'Error: no worker held the lock of the drop in szechuan_run_1' })

    expect(faultProblems(log)).toEqual(['the fault injector failed: Error: no worker held the lock of the drop in szechuan_run_1'])
  })
})

describe("a slowed link's log", () => {
  const slowedLog = (slowdown = aSlowdown()) => aFaultLog({ fault: 'postgres-slowed', downtimes: [], slowdown })

  it('leaves the run usable when both toxics went in and came out on time and the probe through Toxiproxy was slower by at least half the 8 ms its toxics add at least', () => {
    expect(faultProblems(slowedLog())).toEqual([])
    expect(faultProblems(slowedLog(aSlowdown({ slowed: aLinkChange({ toxics: ['latency-downstream', 'latency-upstream'], probe: aProbe(4) }) })))).toEqual([])
  })

  it('makes the run unusable when Toxiproxy answered the slowdown or the restore more than 100 ms after its schedule', () => {
    const slowdown = aSlowdown({
      slowed: aLinkChange({ answeredAt: 320, toxics: ['latency-upstream', 'latency-downstream'], probe: aProbe(10.5) }),
      restored: aLinkChange({ scheduledAt: 10_200, answeredAt: 10_350 }),
    })

    expect(faultProblems(slowedLog(slowdown))).toEqual([
      'the slowdown of the link to Postgres landed 120 ms late, more than 100 ms off its schedule',
      'the restore of the link to Postgres landed 150 ms late, more than 100 ms off its schedule',
    ])
  })

  it('makes the run unusable when Toxiproxy listed anything but both latency toxics after the slowdown, or any toxic after the restore', () => {
    const slowdown = aSlowdown({
      slowed: aLinkChange({ toxics: ['latency-upstream'], probe: aProbe(10.5) }),
      restored: aLinkChange({ scheduledAt: 10_200, answeredAt: 10_215, toxics: ['latency-downstream'] }),
    })

    expect(faultProblems(slowedLog(slowdown))).toEqual([
      'Toxiproxy listed latency-upstream after the slowdown, not latency-upstream and latency-downstream',
      'Toxiproxy still listed latency-downstream after the restore',
    ])
  })

  it('makes the run unusable when the probe through Toxiproxy was slower by less than half the least its toxics add, at the median of its pairs, whatever one pair says', () => {
    const outlier = [...aProbe(3.5).slice(0, 4), { directMs: 1, proxiedMs: 400 }]

    expect(faultProblems(slowedLog(aSlowdown({ slowed: aLinkChange({ toxics: ['latency-upstream', 'latency-downstream'], probe: outlier }) })))).toEqual([
      'after the slowdown the probe through Toxiproxy was 3.5 ms slower than the direct one at the median, under half the 8 ms its toxics add at least',
    ])
  })
})
