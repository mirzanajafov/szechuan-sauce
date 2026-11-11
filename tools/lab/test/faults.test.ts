import { describe, expect, it } from 'vitest'
import { cutTarget, excusedByOutage, faultProblems, faultsForCheck, firstWriteAfter, killsOf, shutdownMsOf, unexplainedStarts } from '../src/faults.ts'
import { aDowntime, aFaultLog, aLinkChange, aProbe, aRedisOutage, aSlowdown, aTickFailure } from './builders.ts'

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

describe("cutting the AOF's tail", () => {
  const recorded = (size: number, modifiedAt: number) => ({ at: modifiedAt + 40, size, modifiedAt })

  it('cuts back to the newest size recorded at or before a second before the kill, and to nothing when no size is that old', () => {
    const records = [recorded(100, 500), recorded(300, 1000), recorded(300, 1000), recorded(900, 1800)]

    expect(cutTarget(records, 2000)).toEqual(recorded(300, 1000))
    expect(cutTarget(records, 1999)).toEqual(recorded(100, 500))
    expect(cutTarget(records, 1400)).toBeUndefined()
  })

  it('finds the first write the cut lost, as the earliest time of a last write recorded after the one it cut back to, and none when nothing was written since', () => {
    const records = [recorded(100, 500), recorded(300, 1000), recorded(300, 1000), recorded(600, 1500), recorded(900, 1800)]

    expect(firstWriteAfter(records, 1000)).toBe(1500)
    expect(firstWriteAfter(records, 1800)).toBeNull()
  })
})

describe("a Redis restart's log", () => {
  const restartLog = (outage = aRedisOutage()) => aFaultLog({ fault: 'redis-killed', downtimes: [], outage })
  const cut = { cutBackTo: 0, lostWindowMs: 1040, firstLostWriteAt: 40, lostWritesMs: 500, sizeBefore: 9000, target: 6000, sizeAfter: 6000 }

  it('leaves the run usable when Redis stopped on time, answered again under a new run id at its old address, and a cut kept what it was meant to', () => {
    expect(faultProblems(restartLog())).toEqual([])
    expect(faultProblems(restartLog(aRedisOutage({ cut, loadWarnings: [] })))).toEqual([])
  })

  it('makes the run unusable when Redis stopped late, never answered, kept its run id or came back at another address', () => {
    expect(faultProblems(restartLog(aRedisOutage({ stoppedAt: 660 })))).toEqual([
      'the stop of szechuan-lab-redis landed 160 ms late, more than 100 ms off its schedule',
    ])
    expect(faultProblems(restartLog(aRedisOutage({ answeredAt: null })))).toEqual(["Redis didn't answer within 10 s of its start"])
    expect(faultProblems(restartLog(aRedisOutage({ runIds: { before: 'a1', after: 'a1' } })))).toEqual(['Redis kept its run id a1, so it never restarted'])
    expect(faultProblems(restartLog(aRedisOutage({ addresses: { before: '172.30.0.2', after: '172.30.0.9' } })))).toEqual([
      'Redis came back at 172.30.0.9, not at 172.30.0.2, where the slot sampler connects',
    ])
  })

  it('judges a graceful stop on the moment it was sent, since Redis stops serving then and only exits after its shutdown, and a kill on when Docker saw it exit', () => {
    const graceful = (outage: Parameters<typeof aRedisOutage>[0]) => aFaultLog({ fault: 'redis-restarted', downtimes: [], outage: aRedisOutage(outage) })

    expect(faultProblems(graceful({ stopSentAt: 510, stoppedAt: 700 }))).toEqual([])
    expect(faultProblems(graceful({ stopSentAt: 650, stoppedAt: 700 }))).toEqual([
      'the stop of szechuan-lab-redis landed 150 ms late, more than 100 ms off its schedule',
    ])
    expect(faultsForCheck(graceful({ stopSentAt: 510, stoppedAt: 700 })).outages).toEqual([{ downSince: 510, answeredAt: 690, lostSince: null }])
  })

  it('makes the run unusable when nothing shows Redis exited after the stop was sent, or a graceful stop took longer than a second to exit', () => {
    const graceful = (outage: Parameters<typeof aRedisOutage>[0]) => aFaultLog({ fault: 'redis-wiped', downtimes: [], outage: aRedisOutage(outage) })
    const dockersZeroTime = Date.parse('0001-01-01T00:00:00Z')

    expect(faultProblems(graceful({ stopSentAt: 510, stoppedAt: null }))).toEqual(['Docker reported no exit of Redis after the stop was sent'])
    expect(faultProblems(graceful({ stopSentAt: 510, stoppedAt: dockersZeroTime }))).toEqual([
      'Redis last exited at 0001-01-01T00:00:00.000Z, before the stop was sent at 1970-01-01T00:00:00.510Z, so nothing shows the stop ended it',
    ])
    expect(faultProblems(graceful({ stopSentAt: 510, stoppedAt: 1600 }))).toEqual([
      'Redis took 1090 ms to exit after the stop was sent, more than the 1000 ms a graceful stop may take',
    ])
    expect(faultProblems(graceful({ stopSentAt: 510, stoppedAt: 1500 }))).toEqual([])
    expect(shutdownMsOf(aRedisOutage({ stopSentAt: 510, stoppedAt: 1500 }))).toBe(990)
  })

  it("makes the run unusable when Redis's run id couldn't be read before the stop or after it answered, or Docker gave it no address after its start", () => {
    expect(faultProblems(restartLog(aRedisOutage({ runIds: { before: null, after: 'b2' } })))).toEqual([
      "Redis's run id couldn't be read before the stop, so nothing can show a new process came back",
    ])
    expect(faultProblems(restartLog(aRedisOutage({ runIds: { before: 'a1', after: null } })))).toEqual([
      "Redis's run id couldn't be read after it answered, so nothing shows a new process came back",
    ])
    expect(faultProblems(restartLog(aRedisOutage({ addresses: { before: '172.30.0.2', after: null } })))).toEqual([
      'Docker gave Redis no address after its start',
    ])
  })

  it('makes the run unusable when the cut left another size, kept the whole file, or ended mid-command, and when a wipe left anything behind', () => {
    const truncated = '1:M 08 Nov 2026 02:47:38.689 # !!! Truncating the AOF appendonly.aof.1.incr.aof at offset 8130 !!!'

    expect(faultProblems(restartLog(aRedisOutage({ cut: { ...cut, sizeAfter: 7000 } })))).toEqual(['the AOF was 7000 bytes after the cut, not 6000'])
    expect(faultProblems(restartLog(aRedisOutage({ cut: { ...cut, target: 9000, sizeAfter: 9000 } })))).toEqual([
      'the cut to 9000 bytes kept all 9000 bytes of the AOF',
    ])
    expect(faultProblems(restartLog(aRedisOutage({ cut, loadWarnings: [truncated] })))).toEqual([
      `Redis loaded the cut AOF short of a whole command: ${truncated}`,
    ])
    expect(faultProblems(restartLog(aRedisOutage({ emptied: false })))).toEqual(["the data directory wasn't empty when Redis started again"])
  })

  it("hands the checker a Redis kill's outage from Docker's stop to Redis's first answer with the time the cut went back to, as a fault that landed, and nothing for a run without a fault", () => {
    expect(faultsForCheck(restartLog(aRedisOutage({ cut })))).toEqual({ faults: true, outages: [{ downSince: 540, answeredAt: 690, lostSince: 0 }] })
    expect(faultsForCheck(restartLog(aRedisOutage({ answeredAt: null })))).toEqual({ faults: true, outages: [] })
    expect(faultsForCheck(restartLog(aRedisOutage({ stoppedAt: null })))).toEqual({ faults: false, outages: [] })
    expect(faultsForCheck(aFaultLog({ fault: 'worker-killed', downtimes: [aDowntime({ killedAt: 1100 })] }))).toEqual({ faults: true, outages: [] })
    expect(faultsForCheck(aFaultLog({ fault: 'worker-killed', downtimes: [aDowntime({ killedAt: null })] }))).toEqual({ faults: false, outages: [] })
    expect(faultsForCheck(undefined)).toEqual({ faults: false, outages: [] })
  })

  it("explains Redis's start the injector made, and no other start of Redis", () => {
    const redisStartedAt = (startedAt: number) => [{ name: 'szechuan-lab-redis', running: true, oomKilled: false, startedAt, restartCount: 0 }]

    expect(unexplainedStarts(redisStartedAt(560), 100, restartLog())).toEqual([])
    expect(unexplainedStarts(redisStartedAt(4000), 100, restartLog())).toHaveLength(1)
  })
})

describe("a worker's failures during Redis's outage", () => {
  const at = (iso: string) => Date.parse(`2026-11-11T06:39:${iso}Z`)
  const log = aFaultLog({
    fault: 'redis-killed',
    downtimes: [],
    outage: aRedisOutage({ stopSentAt: at('31.440'), stoppedAt: at('31.462'), answeredAt: at('32.173') }),
  })
  const reconciler = 'reconciling the slots of redis drops'
  const dropJob = 'moving drops along'
  const maxRetries = 'Reached the max retries per request limit (which is 1). Refer to "maxRetriesPerRequest" option for details.'
  const failed = (task: string, failure: string, failedAt: string, recoveredAt: string | null = '2026-11-11T06:39:35.392Z') => ({
    ...aTickFailure(failure),
    task,
    at: `2026-11-11T06:39:${failedAt}Z`,
    recoveredAt,
  })

  it("excuses the reconciler and the drop job failing on Redis's client from the stop's send until two command timeouts after Redis answered, once they recovered inside that window", () => {
    const excused = [
      failed(reconciler, 'could not reconcile drop 1 (Command timed out)', '34.389502891'),
      failed(dropJob, `could not flag the end of drop 1 in Redis (${maxRetries})`, '33.000'),
      failed(reconciler, 'could not reconcile drop 1 (Connection is closed.)', '31.450'),
    ]

    expect(excusedByOutage(log, excused)).toEqual(excused)
  })

  it('excuses no Postgres failure of either task, no failure that recovered late or never, none from before the send or after the window, none of a task that only talks to Postgres, and none in a run without a Redis outage', () => {
    const failures = [
      failed(reconciler, 'could not reconcile drop 1 (Connection terminated unexpectedly)', '33.000'),
      failed(dropJob, 'could not move drop 1 from open to ended (Connection terminated unexpectedly)', '33.000'),
      failed(reconciler, 'could not reconcile drop 1 (Command timed out)', '34.389', null),
      failed(reconciler, 'could not reconcile drop 1 (Command timed out)', '34.389', '2026-11-11T06:39:36.300Z'),
      failed(reconciler, 'could not reconcile drop 1 (Command timed out)', '31.430'),
      failed(reconciler, 'could not reconcile drop 1 (Command timed out)', '36.300'),
      failed('deciding queued purchases', 'Command timed out', '33.000'),
    ]

    expect(excusedByOutage(log, failures)).toEqual([])
    expect(excusedByOutage(aFaultLog(), [failed(reconciler, 'could not reconcile drop 1 (Command timed out)', '34.389')])).toEqual([])
  })
})
