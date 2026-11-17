import { describe, expect, it } from 'vitest'
import { faultPhases, faultProblems, faultsForCheck, landedWindow, phaseWindow, unexplainedStarts } from '../src/faults.ts'
import { shutdownMsOf } from '../src/redis-restarts.ts'
import { capacityPlan, dropPlan } from '../src/runs.ts'
import { aDowntime, aFaultLog, aLinkChange, aProbe, aRecord, aRedisOutage, aSlowdown } from './builders.ts'

describe("a fault run's log", () => {
  it('leaves the run usable when the injector sent every kill and start within 20 ms of its schedule and Docker carried each out within 500 ms, however late that made it land', () => {
    const atTheBounds = aDowntime({ killSentAt: 1020, killedAt: 1520, startSentAt: 6020, startedAt: 6520 })
    const slowStart = aDowntime({ killSentAt: 1001, killedAt: 1047, startSentAt: 6003, startedAt: 6137 })

    expect(faultProblems(aFaultLog({ downtimes: [atTheBounds, slowStart] }))).toEqual([])
  })

  it('makes the run unusable when the injector sent a kill or a start more than 20 ms after its schedule, or Docker took more than 500 ms to carry it out', () => {
    const log = aFaultLog({ downtimes: [aDowntime({ killSentAt: 1021, killedAt: 1522, startSentAt: 6021, startedAt: 6522 })] })

    expect(faultProblems(log)).toEqual([
      'the injector sent the kill of szechuan-lab-worker-1 21 ms late, more than 20 ms',
      'Docker took 501 ms to kill szechuan-lab-worker-1 after the injector sent it, more than 500 ms',
      'the injector sent the start of szechuan-lab-worker-1 21 ms late, more than 20 ms',
      'Docker took 501 ms to start szechuan-lab-worker-1 after the injector sent it, more than 500 ms',
    ])
  })

  it("judges a lock holder's kill from the end of the keeper's lookup, and the lookup on its own up to 200 ms", () => {
    expect(faultProblems(aFaultLog({ downtimes: [aDowntime({ lookupMs: 200, killSentAt: 1220, killedAt: 1300 })] }))).toEqual([])
    expect(faultProblems(aFaultLog({ downtimes: [aDowntime({ lookupMs: 201, killSentAt: 1222, killedAt: 1300 })] }))).toEqual([
      "looking up the drop's keeper took 201 ms before the kill of szechuan-lab-worker-1, more than 200 ms",
      'the injector sent the kill of szechuan-lab-worker-1 21 ms late, more than 20 ms',
    ])
  })

  it('makes checks that ended after the kill was due a problem of their own, and judges the send from their end', () => {
    expect(faultProblems(aFaultLog({ downtimes: [aDowntime({ checkedAt: 1000 })] }))).toEqual([])
    expect(faultProblems(aFaultLog({ downtimes: [aDowntime({ checkedAt: 1030, killSentAt: 1050, killedAt: 1100 })] }))).toEqual([
      "the injector's checks before the kill of szechuan-lab-worker-1 ended 30 ms after it was due",
    ])
  })

  it("makes a Docker time before the injector's send a problem, since a step of the clock would hide when the kill or the start landed", () => {
    expect(faultProblems(aFaultLog({ downtimes: [aDowntime({ killSentAt: 1002, killedAt: 1002, startSentAt: 6001, startedAt: 6001 })] }))).toEqual([])
    expect(faultProblems(aFaultLog({ downtimes: [aDowntime({ killSentAt: 1002, killedAt: 1001, startSentAt: 6001, startedAt: 5999 })] }))).toEqual([
      "Docker's time for the kill of szechuan-lab-worker-1 falls 1 ms before the injector sent it, so a clock step hides when it landed",
      "Docker's time for the start of szechuan-lab-worker-1 falls 2 ms before the injector sent it, so a clock step hides when it landed",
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
      'Redis came back at 172.30.0.9, not at 172.30.0.2, where the APIs, the workers and the samplers reach it',
    ])
  })

  it('judges a graceful stop on the moment it was sent, since Redis stops serving then and only exits after its shutdown, and a kill on when Docker saw it exit', () => {
    const graceful = (outage: Parameters<typeof aRedisOutage>[0]) => aFaultLog({ fault: 'redis-restarted', downtimes: [], outage: aRedisOutage(outage) })

    expect(faultProblems(graceful({ stopSentAt: 510, stoppedAt: 700 }))).toEqual([])
    expect(faultProblems(graceful({ stopSentAt: 650, stoppedAt: 700 }))).toEqual([
      'the stop of szechuan-lab-redis landed 150 ms late, more than 100 ms off its schedule',
    ])
    expect(faultsForCheck(graceful({ stopSentAt: 510, stoppedAt: 700 })).outages).toEqual([
      { downSince: 510, answerSentAt: 600, answeredAt: 690, lostSince: null },
    ])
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

  it("makes the run unusable when Redis's run id couldn't be read before the stop or after it answered, or Docker gave it no address before the stop or after its start, and judges no read the injector never reached", () => {
    expect(faultProblems(restartLog(aRedisOutage({ runIds: { before: null, after: 'b2' } })))).toEqual([
      "Redis's run id couldn't be read before the stop, so nothing can show a new process came back",
    ])
    expect(faultProblems(restartLog(aRedisOutage({ runIds: { before: 'a1', after: null } })))).toEqual([
      "Redis's run id couldn't be read after it answered, so nothing shows a new process came back",
    ])
    expect(faultProblems(restartLog(aRedisOutage({ addresses: { before: '172.30.0.2', after: null } })))).toEqual([
      'Docker gave Redis no address after its start',
    ])
    expect(faultProblems(restartLog(aRedisOutage({ addresses: { before: null, after: null } })))).toEqual(['Docker gave Redis no address before the stop'])
    expect(faultProblems(restartLog(aRedisOutage({ startedAt: null, addresses: { before: '172.30.0.2', after: null } })))).toEqual([])
    expect(
      faultProblems(restartLog(aRedisOutage({ stopSentAt: null, runIds: { before: null, after: 'b2' }, addresses: { before: null, after: null } }))),
    ).toEqual([])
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
    expect(faultsForCheck(restartLog(aRedisOutage({ cut })))).toEqual({
      faults: true,
      outages: [{ downSince: 540, answerSentAt: 600, answeredAt: 690, lostSince: 0 }],
    })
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

describe("a fault's window", () => {
  const plan = dropPlan('queue', 10_000, 1000)
  const startsAt = 0
  const twoKills = aFaultLog({
    downtimes: [
      aDowntime({ killScheduledAt: 1000, killedAt: 1020, startedAt: 6040, servedAt: 6900 }),
      aDowntime({ container: 'szechuan-lab-worker-2', killScheduledAt: 12_000, killedAt: 12_030, startedAt: 17_035, servedAt: 17_800 }),
    ],
  })

  it('runs from the first scheduled kill until the last restarted container serves again, gaps between downtimes and all, and landed from the first kill Docker reports', () => {
    expect(phaseWindow({ ...plan, fault: 'worker-killed' }, { faultLog: twoKills, startsAt, records: [], endedAt: 0 })).toEqual({
      startedAt: 1000,
      endedAt: 17_800,
    })
    expect(landedWindow(twoKills)).toEqual({ startedAt: 1020, endedAt: 17_800 })
  })

  it("runs from Redis's scheduled stop to its first answer, and landed from the stop Docker reports", () => {
    const faultLog = aFaultLog({ fault: 'redis-killed', downtimes: [], outage: aRedisOutage() })
    expect(phaseWindow({ ...dropPlan('redis', 10_000, 1000), fault: 'redis-killed' }, { faultLog, startsAt, records: [], endedAt: 0 })).toEqual({
      startedAt: 500,
      endedAt: 690,
    })
    expect(landedWindow(faultLog)).toEqual({ startedAt: 540, endedAt: 690 })
  })

  it('gives the slowed run and its proxied baseline the same planned window, so they read phase for phase, and keeps the slowdown as it landed apart', () => {
    const faultLog = aFaultLog({ fault: 'postgres-slowed', downtimes: [], slowdown: aSlowdown() })
    const planned = { startedAt: 5200, endedAt: 15_200 }
    expect(phaseWindow({ ...plan, fault: 'postgres-slowed', proxied: true }, { faultLog, startsAt: 5000, records: [], endedAt: 0 })).toEqual(planned)
    expect(phaseWindow({ ...plan, proxied: true }, { startsAt: 5000, records: [], endedAt: 0 })).toEqual(planned)
    expect(landedWindow(faultLog)).toEqual({ startedAt: 230, endedAt: 10_215 })
  })

  it("runs a room row's 'during' from the fault's landing to the first admission after it, and reports the room's recovery from there", () => {
    const admitted = (endedAt: number) =>
      aRecord({
        buyer: 1,
        type: 'status',
        key: null,
        scheduledAt: endedAt - 10,
        sentAt: endedAt - 10,
        endedAt,
        status: 200,
        answer: { outcome: 'admitted', admission: 'a', expiresAt: '2026-11-11T06:40:00.000Z' },
      })
    const faultLog = aFaultLog({ fault: 'redis-wiped', downtimes: [], outage: aRedisOutage({ stopScheduledAt: 8000, stoppedAt: 8020, answeredAt: 8700 }) })
    const plan = { ...dropPlan('update', 10_000, 1000), admissionRate: 800, fault: 'redis-wiped' } as const
    const records = [admitted(6000), admitted(20_000), admitted(37_000), admitted(39_000)]

    expect(faultPhases(plan, { faultLog, startsAt: 0, records, endedAt: 90_000 })).toMatchObject({
      faultWindow: { startedAt: 8020, endedAt: 20_000 },
      roomRecovery: { landedAt: 8020, admittedAgain: true, untilAdmissionMs: 11_980, admissionsIn30s: 2 },
    })
    expect(faultPhases(plan, { faultLog, startsAt: 0, records: [admitted(6000)], endedAt: 90_000 })).toMatchObject({
      roomRecovery: { admittedAgain: false, untilAdmissionMs: 81_980, admissionsIn30s: 0 },
    })
    expect(faultPhases({ ...dropPlan('update', 10_000, 1000), fault: 'redis-wiped' }, { faultLog, startsAt: 0, records, endedAt: 90_000 })).not.toHaveProperty(
      'roomRecovery',
    )
  })

  it('gives the phases around it to any run that has one, whatever reports them, and none to a capacity cell or an undisturbed run', () => {
    const records = [aRecord({ buyer: 1, scheduledAt: 990, sentAt: 1020, leftQueueAt: 1020, endedAt: 1100 })]
    const killed = { ...plan, fault: 'worker-killed' as const }

    expect(faultPhases(killed, { faultLog: twoKills, startsAt, endedAt: 0, records })).toMatchObject({
      faultWindow: { startedAt: 1000, endedAt: 17_800 },
      phases: { before: null, during: { requests: { count: 1 } }, scheduleLagP99Ms: { before: null, during: 30 } },
    })
    expect(faultPhases(plan, { startsAt, endedAt: 0, records })).toBeNull()
    expect(faultPhases(capacityPlan('update', 1600), { faultLog: twoKills, startsAt, endedAt: 0, records })).toBeNull()
  })

  it("is none for an undisturbed run, or for a fault whose end its log can't give", () => {
    const killed = { ...plan, fault: 'worker-killed' as const }
    const unserved = aFaultLog({ downtimes: [aDowntime(), aDowntime({ servedAt: null })] })
    const unanswered = aFaultLog({ fault: 'redis-killed', downtimes: [], outage: aRedisOutage({ answeredAt: null }) })
    const unrestored = aFaultLog({
      fault: 'postgres-slowed',
      downtimes: [],
      slowdown: aSlowdown({ restored: aLinkChange({ scheduledAt: 10_200, answeredAt: null }) }),
    })
    expect(phaseWindow(plan, { startsAt, records: [], endedAt: 0 })).toBeNull()
    expect(phaseWindow(killed, { startsAt, records: [], endedAt: 0 })).toBeNull()
    expect(phaseWindow(killed, { faultLog: unserved, startsAt, records: [], endedAt: 0 })).toBeNull()
    expect(landedWindow(unserved)).toBeNull()
    expect(phaseWindow({ ...dropPlan('redis', 10_000, 1000), fault: 'redis-killed' }, { faultLog: unanswered, startsAt, records: [], endedAt: 0 })).toBeNull()
    expect(landedWindow(unanswered)).toBeNull()
    expect(landedWindow(unrestored)).toBeNull()
  })
})
