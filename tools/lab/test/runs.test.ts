import { phoneSolveTimes, scriptSolveTimes } from '@szechuan/loadgen'
import { describe, expect, expectTypeOf, it } from 'vitest'
import { openingMarginMs } from '../../../apps/api/src/config.ts'
import { explainedBySteps } from '../src/clock-steps.ts'
import type { CapacityMetrics } from '../src/metrics.ts'
import type { Defenses } from '../src/system.ts'
import {
  type BalancerReading,
  capacityPlan,
  containersAfter,
  countersComparable,
  failedWithLogs,
  tracedSetup,
  disturbanceOf,
  disturbed,
  type DropPlan,
  dropPlan,
  dropSetup,
  generatorOptions,
  generatorOutputs,
  judgedVerdict,
  loggedSettling,
  needsRedis,
  type Outcome,
  problems,
  readInFull,
  reportedExplained,
  reportedLogs,
  planRefusal,
  roomFieldsRefusal,
  routesOf,
  type Run,
  samplesSlots,
  sweptSince,
  uncheckedCapacityCell,
  type UncheckedCell,
  uncheckedProblems,
  unsampledRedisDrop,
  untilLogged,
  verdictAsExpected,
  wrongBecause,
} from '../src/runs.ts'
import type { Verdict, Violation } from '@szechuan/invariants'
import {
  aClockStep,
  aDowntime,
  aDropSetup,
  aFaultLog,
  aJudgedRun,
  aRecord,
  aRedisOutage,
  aRefusedWrite,
  aSettledDrop,
  aTickFailure,
  aVerdict,
  committedAfterTheEnd,
  committedBeforeTheStart,
  labStart,
  runStartMicros,
} from './builders.ts'

const admittedAt = (endedAt: number) =>
  aRecord({
    buyer: 1,
    type: 'status',
    key: null,
    scheduledAt: endedAt - 10,
    sentAt: endedAt - 10,
    leftQueueAt: endedAt - 10,
    endedAt,
    status: 200,
    answer: { outcome: 'admitted', admission: 'an admission', expiresAt: '2026-11-11T06:40:00.000Z' },
  })
const fine = { scheduleLagP99Ms: 1, requests: { count: 100, errorShare: 0, busyShare: 0, rejected: 0 } }

describe('a drop plan', () => {
  it("names its database connections only when it asks for some, so a plan at the lab's default pool keeps the shape of the committed ones", () => {
    expect(dropPlan('naive', 2500, 1000)).toEqual({ kind: 'drop', approach: 'naive', burst: 2500, stock: 1000 })
    expect(dropPlan('naive', 2500, 1000, 4)).toEqual({ kind: 'drop', approach: 'naive', burst: 2500, stock: 1000, databaseConnections: 4 })
  })

  it("hands its run only its fault and its proxy, so a run's raw record doesn't repeat the plan at its top level", () => {
    expect(disturbanceOf({ ...dropPlan('update', 2500, 1000), proxied: true, fault: 'postgres-slowed' })).toEqual({ proxied: true, fault: 'postgres-slowed' })
    expect(disturbanceOf({ ...dropPlan('update', 2500, 1000), fault: 'worker-killed' })).toEqual({ fault: 'worker-killed' })
    expect(disturbanceOf(dropPlan('update', 2500, 1000, 4))).toEqual({})
  })

  it('sets up its drop with its own sweep interval only when it names one, so every other run keeps the workers at their default', () => {
    expect(dropSetup({ ...dropPlan('update', 10_000, 1000), sweepTickMs: 50 })).toEqual({
      approach: 'update',
      stock: 1000,
      holdSeconds: 10,
      sellingSeconds: 120,
      sweepTickMs: 50,
    })
    expect(dropSetup(dropPlan('update', 10_000, 1000))).not.toHaveProperty('sweepTickMs')
  })

  it("hands its drop the defenses it names, and names none when it says nothing, so the committed plans' setups keep their shape", () => {
    const defenses = { limits: true, proofOfWork: true } as const

    expect(dropSetup({ ...dropPlan('update', 10_000, 1000), defenses }).defenses).toEqual(defenses)
    expect(dropSetup(dropPlan('update', 10_000, 1000))).not.toHaveProperty('defenses')
    expectTypeOf<{ limits: true; proofOfWork: false }>().not.toExtend<Defenses>()
    expectTypeOf<{ limits: false; proofOfWork: false }>().toExtend<Defenses>()
  })

  it("carries a plan's bot mutants to the APIs, and none for a plan without them", () => {
    const mutants = ['M13', 'M15'] as const

    expect(dropSetup({ ...dropPlan('update', 10_000, 1000), mutants }).mutants).toEqual(mutants)
    expect(dropSetup(dropPlan('update', 10_000, 1000))).not.toHaveProperty('mutants')
  })

  it("hands the generator its fleet, signing up through the account limit only when the plan's limits are on", () => {
    const fleet = { addresses: 1000 } as const

    expect(dropSetup({ ...dropPlan('update', 10_000, 1000), fleet }).fleet).toEqual(fleet)
    expect(generatorOptions({ fleet })).toEqual(['--fleet', '1000'])
    expect(generatorOptions({ fleet, defenses: { limits: true, proofOfWork: true } })).toEqual(['--fleet', '1000:signup'])
    expect(generatorOptions({ fleet: { addresses: 20 }, defenses: { limits: false, proofOfWork: false } })).toEqual(['--fleet', '20'])
    expect(generatorOptions({})).toEqual([])
  })

  it("hands the generator the swarm's lead on the start, and refuses one on a room plan, where the swarm joins the line instead", () => {
    const fleet = { addresses: 1000, swarmLeadMs: 150 } as const
    const room = { ...dropPlan('update', 10_000, 1000), admissionShare: 0.8, earlyShare: 0.5 }

    expect(generatorOptions({ fleet, defenses: { limits: true, proofOfWork: true } })).toEqual(['--fleet', '1000:signup', '--swarm-lead-ms', '150'])
    expect(roomFieldsRefusal({ ...dropPlan('update', 10_000, 1000), fleet })).toBeUndefined()
    expect(roomFieldsRefusal({ ...room, fleet })).toMatch('only a plan without a room has a swarm that presses buy before the start')
    expect(roomFieldsRefusal({ ...room, fleet: { addresses: 1000 } })).toBeUndefined()
  })

  it("refuses a swarm's lead the generator would refuse, a whole number of ms under the hammer's 2 s, before the plan runs", () => {
    const leading = (swarmLeadMs: number) => ({ ...dropPlan('update', 10_000, 1000), fleet: { addresses: 1000 as const, swarmLeadMs } })

    expect(planRefusal(leading(150))).toBeUndefined()
    expect(planRefusal(leading(1999))).toBeUndefined()
    for (const lead of [0, 1.5, 2000]) expect(planRefusal(leading(lead))).toMatch("under the hammer's 2000")
    expect(planRefusal({ ...leading(150), admissionShare: 0.8, earlyShare: 0.5 })).toMatch('only a plan without a room has a swarm that presses buy')
    expect(planRefusal(capacityPlan('update', 1600))).toBeUndefined()
  })

  it("hands the generator a room plan's share of early humans, and refuses a room plan that doesn't state it or a plan without a room that does", () => {
    const unstated = { ...dropPlan('update', 10_000, 1000), admissionShare: 0.8 }
    const room = { ...unstated, earlyShare: 0.5 }

    expect(dropSetup({ ...room, admissionRate: 160 }).earlyShare).toBe(0.5)
    expect(generatorOptions({ fleet: { addresses: 20 }, earlyShare: 0.5 })).toEqual(['--fleet', '20', '--early-share', '0.5'])
    expect(roomFieldsRefusal(room)).toBeUndefined()
    expect(roomFieldsRefusal(dropPlan('update', 10_000, 1000))).toBeUndefined()
    expect(roomFieldsRefusal(unstated)).toMatch('a room plan states the share')
    expect(roomFieldsRefusal({ ...dropPlan('update', 10_000, 1000), earlyShare: 0.5 })).toMatch('only a room plan has humans who arrive before the start')
  })

  it("records the phone's solve times for a room drop, and the script's beside them when the fleet joins its line", () => {
    const room = { ...dropPlan('update', 10_000, 1000), admissionRate: 160, earlyShare: 0.5 }

    expect(dropSetup(room)).toMatchObject({ solveTimes: phoneSolveTimes })
    expect(dropSetup(room)).not.toHaveProperty('scriptSolveTimes')
    expect(dropSetup({ ...room, fleet: { addresses: 20 } })).toMatchObject({ solveTimes: phoneSolveTimes, scriptSolveTimes })
    expect(dropSetup({ ...dropPlan('update', 10_000, 1000), fleet: { addresses: 20 } })).not.toHaveProperty('solveTimes')
  })

  it('hands the APIs a room plan in arrival order, and refuses arrival order on a plan without a room, which has no line', () => {
    const room = { ...dropPlan('update', 10_000, 1000), admissionShare: 0.8, earlyShare: 0.5, lineOrder: 'arrival' as const }

    expect(dropSetup({ ...room, admissionRate: 160 }).lineOrder).toBe('arrival')
    expect(dropSetup(dropPlan('update', 10_000, 1000))).not.toHaveProperty('lineOrder')
    expect(roomFieldsRefusal(room)).toBeUndefined()
    expect(roomFieldsRefusal({ ...dropPlan('update', 10_000, 1000), lineOrder: 'arrival' })).toMatch('only a room plan has a line to put in arrival order')
  })

  it('starts the lab Redis for a drop with the limits on, since the limits count there, room or no room', () => {
    expect(needsRedis({ approach: 'update', defenses: { limits: true, proofOfWork: true } })).toBe(true)
    expect(needsRedis({ approach: 'update', defenses: { limits: false, proofOfWork: false } })).toBe(false)
    expect(needsRedis({ approach: 'update' })).toBe(false)
  })
})

describe('an unchecked capacity cell', () => {
  it("can't stand in for a checked run anywhere a series reads one, since it has no verdict", () => {
    expectTypeOf<UncheckedCell>().not.toExtend<Run>()
    expectTypeOf<Outcome['run']>().toEqualTypeOf<Run>()
    expectTypeOf<UncheckedCell>().not.toExtend<Parameters<typeof problems>[0]>()
    expectTypeOf(uncheckedCapacityCell).returns.resolves.toEqualTypeOf<{ cell: UncheckedCell; metrics: CapacityMetrics }>()
  })

  it("is held to every rule that needs no verdict: the generator, its containers, its workers' ticks and refused writes", () => {
    const fine = { scheduleLagP99Ms: 3, requests: { count: 1000, errorShare: 0, busyShare: 0, rejected: 0 } }
    const cell: UncheckedCell = {
      unchecked: true,
      database: 'szechuan_run_1',
      load: { startedAt: labStart, endedAt: labStart + 13_000 },
      startsAt: labStart,
      records: [],
      balancer: [],
      stopped: [],
      restarted: [],
      wallClock: aJudgedRun(aVerdict(false)).wallClock,
      tickFailures: [],
      refusedWrites: [],
      setup: aDropSetup(),
      loadWalBytes: 70_000_000,
    }
    expect(uncheckedProblems(cell, fine)).toEqual([])
    expect(uncheckedProblems(cell, { ...fine, scheduleLagP99Ms: 25 })).toHaveLength(1)
    expect(uncheckedProblems({ ...cell, stopped: ['szechuan-lab-api-1 exited'] }, fine)).toEqual(['container szechuan-lab-api-1 exited'])
    expect(uncheckedProblems({ ...cell, tickFailures: [aTickFailure('canceling statement due to statement timeout')] }, fine)).toHaveLength(1)
    expect(uncheckedProblems({ ...cell, refusedWrites: [aRefusedWrite('reservations_confirmed_before_expiry')] }, fine)).toEqual([
      'a write was refused by reservations_confirmed_before_expiry',
    ])
  })
})

describe("a run's slot sampler", () => {
  it('samples the slots of a redis drop, unless the plan turns the sampler off, and of nothing else', () => {
    expect(samplesSlots(dropPlan('redis', 10_000, 1000))).toBe(true)
    expect(samplesSlots(unsampledRedisDrop(10_000, 1000))).toBe(false)
    expect(samplesSlots(capacityPlan('redis', 3200))).toBe(false)
    expect(samplesSlots(dropPlan('update', 10_000, 1000))).toBe(false)
  })

  it('is turned off only in an undisturbed redis drop plan, so a fault never runs without the samples that check it', () => {
    expect(unsampledRedisDrop(10_000, 1000)).toEqual({ kind: 'drop', approach: 'redis', burst: 10_000, stock: 1000, slotSampler: 'off' })
    expect(disturbanceOf(unsampledRedisDrop(10_000, 1000))).toEqual({})
    expectTypeOf<Extract<DropPlan, { slotSampler: 'off' }>['approach']>().toEqualTypeOf<'redis'>()
    expectTypeOf<Extract<DropPlan, { slotSampler: 'off' }>['fault']>().toEqualTypeOf<undefined>()
    expectTypeOf<Extract<DropPlan, { slotSampler: 'off' }>['proxied']>().toEqualTypeOf<undefined>()
  })
})

describe('a capacity plan', () => {
  it('names its database connections only when it asks for some, as a drop plan does', () => {
    expect(capacityPlan('update', 800)).toEqual({ kind: 'capacity', approach: 'update', rate: 800 })
    expect(capacityPlan('update', 800, 64)).toEqual({ kind: 'capacity', approach: 'update', rate: 800, databaseConnections: 64 })
  })
})

describe("a redis run's slot load", () => {
  it("makes the run unusable unless the slots were ready the reconciler's opening margin before the start, since a later load may be followed by a compare inside the load", () => {
    const fine = { scheduleLagP99Ms: 3, requests: { count: 1000, errorShare: 0, busyShare: 0, rejected: 0 } }
    const readyAt = (fromStart: number) => aJudgedRun(aVerdict(false), { slotLoad: { dropCreatedAt: labStart - 15_000, readyBy: labStart + fromStart } })
    expect(problems(readyAt(-openingMarginMs), fine)).toEqual([])
    expect(problems(readyAt(-openingMarginMs + 1), fine)).toEqual([
      `the slots weren't ready 5000 ms before the start (ready by -4999 ms from it), so the reconciler may compare inside the load`,
    ])
    expect(problems(aJudgedRun(aVerdict(false)), fine)).toEqual([])
  })
})

describe('a saturated capacity cell', () => {
  it('is used, since timeouts and errors past the plateau are its result, and only the generator, the API refusing requests or a stopped container make it unusable', () => {
    const saturated = { scheduleLagP99Ms: 13.2, requests: { count: 207_000, errorShare: 0.979, busyShare: 0, rejected: 0 } }
    expect(problems(aJudgedRun(aVerdict(false)), saturated)).toEqual([])
    expect(verdictAsExpected(capacityPlan('update', 3200), aJudgedRun(aVerdict(false)))).toBe(true)
    expect(problems(aJudgedRun(aVerdict(false)), { ...saturated, scheduleLagP99Ms: 25 })).toHaveLength(1)
    expect(problems(aJudgedRun(aVerdict(false)), { ...saturated, requests: { ...saturated.requests, rejected: 1 } })).toHaveLength(1)
    expect(problems(aJudgedRun(aVerdict(false), { stopped: ['szechuan-lab-api-1 exited'] }), saturated)).toHaveLength(1)
  })
})

describe('a Redis restart run', () => {
  it("leaves out of its problems a Redis task's failure that the outage explains, and keeps every other failure", () => {
    const stoppedAt = Date.parse('2026-11-11T06:39:31.462Z')
    const outage = aRedisOutage({ stopScheduledAt: stoppedAt, stopSentAt: stoppedAt - 20, stoppedAt, answeredAt: Date.parse('2026-11-11T06:39:32.173Z') })
    const faultLog = aFaultLog({ fault: 'redis-killed', downtimes: [], outage })
    const failed = (task: string, failure: string) => ({
      ...aTickFailure(failure),
      task,
      at: '2026-11-11T06:39:34.389Z',
      recoveredAt: '2026-11-11T06:39:35.392Z',
    })
    const explained = failed('reconciling the slots of redis drops', 'could not reconcile drop 1 (Command timed out)')
    const unexplained = { ...aTickFailure('too many clients'), at: '2026-11-11T06:39:34.389Z' }
    const dropJobOnPostgres = failed('moving drops along', 'could not move drop 1 from open to ended (Connection terminated unexpectedly)')
    const reconcilerOnPostgres = failed('reconciling the slots of redis drops', 'could not reconcile drop 1 (Connection terminated unexpectedly)')

    expect(
      problems(
        aJudgedRun(aVerdict(false), {
          faultLog,
          tickFailures: [explained, unexplained, dropJobOnPostgres, reconcilerOnPostgres],
          setup: aDropSetup({ approach: 'redis' }),
        }),
        fine,
      ),
    ).toEqual([
      'szechuan-lab-worker-1 failed sweeping expired holds: too many clients',
      'szechuan-lab-worker-1 failed moving drops along: could not move drop 1 from open to ended (Connection terminated unexpectedly)',
      'szechuan-lab-worker-1 failed reconciling the slots of redis drops: could not reconcile drop 1 (Connection terminated unexpectedly)',
    ])
  })

  describe('with a sweep interval of its own', () => {
    const swept = aDropSetup({ sweepTickMs: 50 })
    const cost = { ticksPerSecond: 19.6, busyShare: 0.02, tickP50Ms: 0.8, tickP99Ms: 3.1 }
    const expiry = (count: number, released: number, worker2: typeof cost | null = cost) => ({
      lateness: { count, p50Ms: 30, p99Ms: 55, maxMs: 60 },
      released,
      workers: { 'szechuan-lab-worker-1': cost, 'szechuan-lab-worker-2': worker2 },
    })
    const judged = (expired: ReturnType<typeof expiry> | null) => problems(aJudgedRun(aVerdict(false), { setup: swept, expiry: expired }), fine)

    it('is usable when every worker logged its sweeps and they released exactly the holds Postgres has expired', () => {
      expect(judged(expiry(12, 12))).toEqual([])
    })

    it('is unusable when no hold expired, since it measured no lateness', () => {
      expect(judged(expiry(0, 0))).toEqual(['no hold expired, so the run measured no lateness at a 50 ms sweep'])
    })

    it("is unusable when the sweepers' lines don't add up to the expired holds, as when their format drifted and none was read", () => {
      expect(judged(expiry(12, 0))).toEqual([
        "the workers logged 0 holds swept where Postgres has 12 expired, so their lines can't be read as the run's sweeps",
      ])
    })

    it('is unusable when a worker logged no sweep during the drop, or the run read no expiry at all', () => {
      expect(judged(expiry(12, 12, null))).toEqual(['szechuan-lab-worker-2 logged no sweeps during the drop'])
      expect(judged(null)).toEqual(['the run swept every 50 ms but read no expiry'])
    })

    it('reads no expiry for a run at the default sweep', () => {
      expect(problems(aJudgedRun(aVerdict(false)), fine)).toEqual([])
    })
  })

  it("judges an update room drop under a Redis wipe by update's rules: only the room's admissions are excused, and any violation is wrong", () => {
    const stoppedAt = Date.parse('2026-11-11T06:39:31.462Z')
    const outage = aRedisOutage({ stopScheduledAt: stoppedAt, stopSentAt: stoppedAt - 20, stoppedAt, answeredAt: Date.parse('2026-11-11T06:39:32.173Z') })
    const faultLog = aFaultLog({ fault: 'redis-wiped', downtimes: [], outage })
    const failed = (task: string, failure: string) => ({
      ...aTickFailure(failure),
      task,
      at: '2026-11-11T06:39:32.300Z',
      recoveredAt: '2026-11-11T06:39:32.500Z',
    })
    const tickFailures = [
      failed('admitting buyers from the room', 'could not admit from the room of drop 1 (Command timed out)'),
      failed('moving drops along', 'could not flag the end of drop 1 in Redis (Command timed out)'),
    ]
    const setup = aDropSetup({ admissionRate: 800 })
    const records = [admittedAt(stoppedAt - 1500)]
    const plan = { ...dropPlan('update', 10_000, 1000), admissionRate: 800, fault: 'redis-wiped' } as const

    expect(problems(aJudgedRun(aVerdict(false), { faultLog, tickFailures, setup, records }), fine)).toEqual([
      'szechuan-lab-worker-1 failed moving drops along: could not flag the end of drop 1 in Redis (Command timed out)',
    ])
    expect(verdictAsExpected(plan, aJudgedRun(aVerdict(true), { faultLog, setup, records }))).toBe(false)
    expect(verdictAsExpected(plan, aJudgedRun(aVerdict(false), { faultLog, setup, records }))).toBe(true)
  })

  it('makes a room row unusable when its fault landed before the room admitted anyone, or a wipe before a cursor could be saved', () => {
    const stoppedAt = Date.parse('2026-11-11T06:39:31.462Z')
    const outage = aRedisOutage({ stopScheduledAt: stoppedAt, stopSentAt: stoppedAt - 20, stoppedAt, answeredAt: Date.parse('2026-11-11T06:39:32.173Z') })
    const setup = aDropSetup({ admissionRate: 800 })
    const judged = (fault: 'redis-wiped' | 'redis-tail-lost', admittedBefore: number) =>
      problems(
        aJudgedRun(aVerdict(false), { faultLog: aFaultLog({ fault, downtimes: [], outage }), setup, records: [admittedAt(stoppedAt - admittedBefore)] }),
        fine,
      )

    expect(judged('redis-tail-lost', 10)).toEqual([])
    expect(judged('redis-tail-lost', -10)).toEqual(['the fault landed before the room had admitted anyone, so it hit no running room'])
    expect(judged('redis-wiped', 1500)).toEqual([])
    expect(judged('redis-wiped', 500)).toEqual([
      'the wipe landed before the room had admitted anyone a second earlier, so it had no saved cursor to rebuild from',
    ])
  })
})

describe('what a run leaves behind', () => {
  it("removes the run's Redis and its data after a room drop on any approach, as after a redis run, so the next room plan starts clean", async () => {
    const removedAfter = async (setup: Parameters<typeof containersAfter>[1]) => {
      const asked: string[][] = []
      const host = {
        local: true,
        docker: (args: readonly string[]) => {
          asked.push([...args])
          return Promise.resolve('')
        },
        logs: () => Promise.resolve(),
      }
      for (const remove of containersAfter(host, setup, {})) await remove()
      return asked.some((args) => args.join(' ') === 'volume rm -f szechuan-lab-redis-data')
    }
    const settings = { stock: 1000, holdSeconds: 10, sellingSeconds: 120 }

    expect(await removedAfter({ approach: 'update', ...settings, admissionRate: 800 })).toBe(true)
    expect(await removedAfter({ approach: 'redis', ...settings })).toBe(true)
    expect(await removedAfter({ approach: 'update', ...settings })).toBe(false)
  })

  it('removes the activity sampler after a traced run, which is the only kind that starts one', async () => {
    const removed = async (setup: Parameters<typeof containersAfter>[1]) => {
      const asked: string[] = []
      const host = {
        local: true,
        docker: (args: readonly string[]) => {
          asked.push(args.join(' '))
          return Promise.resolve('')
        },
        logs: () => Promise.resolve(),
      }
      for (const remove of containersAfter(host, setup, {})) await remove()
      return asked.includes('rm -f szechuan-lab-activity-sampler')
    }
    const settings = { approach: 'update', stock: 1000, holdSeconds: 10, sellingSeconds: 120 } as const

    expect(await removed({ ...settings, traced: true })).toBe(true)
    expect(await removed(settings)).toBe(false)
  })
})

describe("a traced run's setup", () => {
  it('says it was traced, and an untraced one stays as it was', () => {
    const setup = { approach: 'update', stock: 1000, holdSeconds: 10, sellingSeconds: 120 } as const

    expect(tracedSetup(setup, true)).toEqual({ ...setup, traced: true })
    expect(tracedSetup(setup, false)).toEqual(setup)
  })
})

describe('a run that failed before its own record was kept', () => {
  const logs = { workers: {}, postgres: { refusedWrites: [], checkpoints: [], linesRead: 1 } }

  it('carries the error that failed it as its cause, and a failure to keep its trace beside that error, never in its place', () => {
    const failed = new Error('the generator shard exited with 1')
    const unkept = new Error('ENOSPC')

    expect(failedWithLogs(failed, logs).cause).toBe(failed)
    const both = failedWithLogs(failed, logs, undefined, unkept).cause
    expect(both).toBeInstanceOf(AggregateError)
    expect(both instanceof AggregateError && both.errors).toEqual([failed, unkept])
  })
})

describe("the cluster's counters around a run's load", () => {
  const started = new Date('2026-12-05T16:00:00.123Z')
  const counters = (walBytes: number, overrides: { startedAt?: Date; walReset?: string } = {}) => ({
    wal: { wal_bytes: walBytes, wal_fpi: 10, stats_reset: overrides.walReset ?? '2026-12-05T16:00:00.200Z' },
    checkpointer: { num_timed: 3, stats_reset: '2026-12-05T16:00:00.200Z' },
    slru: [],
    postgres_started_at: overrides.startedAt ?? started,
  })

  it('compare when the same server, never reset, only counted up between them', () => {
    expect(countersComparable(counters(1000), counters(5000))).toBe(true)
  })

  it("don't compare across a restart, a millisecond apart included, a reset of either view, a count that went down, or a read that failed", () => {
    expect(countersComparable(counters(1000), counters(5000, { startedAt: new Date('2026-12-05T16:00:00.124Z') }))).toBe(false)
    expect(countersComparable(counters(1000), counters(5000, { walReset: '2026-12-05T16:01:00.000Z' }))).toBe(false)
    expect(countersComparable(counters(5000), counters(1000))).toBe(false)
    expect(countersComparable('could not be read: Error: connection refused', counters(5000))).toBe(false)
    expect(countersComparable(counters(1000), undefined)).toBe(false)
  })
})

describe("a run's routes to its stores", () => {
  it("pins the lab Redis's fixed address for the APIs and workers of a redis run or any room drop, and reaches Postgres through Toxiproxy only in a proxied run", () => {
    expect(routesOf({ approach: 'redis' }, false)).toEqual({ postgres: 'direct', redisAddress: '10.77.0.10' })
    expect(routesOf({ approach: 'redis' }, true)).toEqual({ postgres: 'proxied', redisAddress: '10.77.0.10' })
    expect(routesOf({ approach: 'update' }, false)).toEqual({ postgres: 'direct' })
    expect(routesOf({ approach: 'queue' }, true)).toEqual({ postgres: 'proxied' })
    expect(routesOf({ approach: 'update', admissionRate: 800 }, false)).toEqual({ postgres: 'direct', redisAddress: '10.77.0.10' })
  })

  it('refuses a Redis restart in a run that starts no Redis of its own, before it touches Docker', async () => {
    const asked: string[][] = []
    const host = {
      local: true,
      docker: (args: readonly string[]) => {
        asked.push([...args])
        return Promise.resolve('')
      },
      logs: () => Promise.resolve(),
    }

    await expect(disturbed(host, { system: '0-11', clients: '12-15' }, { fault: 'redis-killed' }, { approach: 'update' })).rejects.toThrow(
      'redis-killed needs a run with a Redis of its own, a redis run or a room drop',
    )
    expect(asked).toEqual([])
  })
})

describe('a proxied run', () => {
  it('is unusable when a backend of its database reached Postgres around the proxy, so the slow link it reports is the one its system went through', () => {
    const path = { proxy: '172.30.0.3', inBurst: { '172.30.0.3': 40, '172.30.0.5': 2 }, atLoadEnd: { '172.30.0.3': 12 } }

    expect(problems(aJudgedRun(aVerdict(false), { path }), fine)).toEqual([
      '2 backends of the run database came from 172.30.0.5 in the burst, not through the proxy at 172.30.0.3',
    ])
  })
})

describe("a run's verdict", () => {
  it("is as expected when naive at the lab's default pool of 20 oversells, since a harness that sees no oversell there proves nothing", () => {
    expect(verdictAsExpected(dropPlan('naive', 2500, 1000), aJudgedRun(aVerdict(true)))).toBe(true)
    expect(verdictAsExpected(dropPlan('naive', 2500, 1000), aJudgedRun(aVerdict(false)))).toBe(false)
  })

  it('takes naive behind the room with races only, oversold or not, since whether the room keeps it from overselling is the question', () => {
    const behindTheRoom = { ...dropPlan('naive', 10_000, 1000), admissionShare: 0.8, admissionRate: 400 }

    expect(verdictAsExpected(behindTheRoom, aJudgedRun(aVerdict(false)))).toBe(true)
    expect(verdictAsExpected(behindTheRoom, aJudgedRun(aVerdict(true)))).toBe(true)
    expect(verdictAsExpected(behindTheRoom, aJudgedRun({ ...aVerdict(false), violations: [{ invariant: 'I3', message: 'a unit was lost' }] }))).toBe(false)
  })

  it('takes any verdict from naive below the default pool, since whether it oversells there is the result', () => {
    expect(verdictAsExpected(dropPlan('naive', 2500, 1000, 1), aJudgedRun(aVerdict(false)))).toBe(true)
    expect(verdictAsExpected(dropPlan('naive', 2500, 1000, 4), aJudgedRun(aVerdict(true)))).toBe(true)
  })

  it("still wants naive at the default pool to oversell when its plan names it, so e1b-naive's 20 is the session's own control", () => {
    expect(verdictAsExpected(dropPlan('naive', 2500, 1000, 20), aJudgedRun(aVerdict(false)))).toBe(false)
    expect(verdictAsExpected(dropPlan('naive', 2500, 1000, 20), aJudgedRun(aVerdict(true)))).toBe(true)
  })

  it("lets naive break only what its race breaks, oversell and the counter's lost updates, so any other violation is a bug at any pool, and reads the oversell from maxOversell", () => {
    const breaking = (maxOversell: number, ...invariants: Violation['invariant'][]): Verdict => ({
      ...aVerdict(false),
      maxOversell,
      violations: invariants.map((invariant) => ({ invariant, message: `${invariant} broke` })),
    })
    expect(verdictAsExpected(dropPlan('naive', 2500, 1000), aJudgedRun(breaking(312, 'I1', 'I2')))).toBe(true)
    expect(verdictAsExpected(dropPlan('naive', 2500, 1000), aJudgedRun(breaking(0, 'I2')))).toBe(false)
    expect(verdictAsExpected(dropPlan('naive', 2500, 1000), aJudgedRun(breaking(312, 'I1', 'I4')))).toBe(false)
    expect(verdictAsExpected(dropPlan('naive', 2500, 1000, 1), aJudgedRun(breaking(0, 'I2')))).toBe(true)
    expect(verdictAsExpected(dropPlan('naive', 2500, 1000, 1), aJudgedRun(breaking(0, 'I3')))).toBe(false)
    expect(verdictAsExpected(dropPlan('naive', 2500, 1000, 4), aJudgedRun(breaking(12, 'I1', 'stream')))).toBe(false)
  })

  it('is as expected when every other approach passes the check, whatever its database connections', () => {
    expect(verdictAsExpected(dropPlan('update', 2500, 1000), aJudgedRun(aVerdict(false)))).toBe(true)
    expect(verdictAsExpected(dropPlan('optimistic', 2500, 1000), aJudgedRun(aVerdict(true)))).toBe(false)
    expect(verdictAsExpected(dropPlan('update', 2500, 1000, 4), aJudgedRun(aVerdict(true)))).toBe(false)
  })
})

describe('a run that cannot be used', () => {
  it('is one whose verdict says the slot samples were too sparse to judge by', () => {
    const sparse = 'the slot sampler went 450 ms without a sample, more than the one missed sample the release bound allows'
    const verdict = { ...aVerdict(false), longestSlotOutMs: 90, longestSlotSampleGapMs: 450, sparseSampling: sparse }

    expect(problems(aJudgedRun(verdict), fine)).toEqual([sparse])
    expect(problems(aJudgedRun(aVerdict(false)), fine)).toEqual([])
  })

  it('is one whose generator lagged 20 ms at p99 with no fault planned, proxied or not, while a run whose plan carried a fault gets up to 50', () => {
    const lagged = (scheduleLagP99Ms: number) => ({ ...fine, scheduleLagP99Ms })
    const faultRun = aJudgedRun(aVerdict(false), { faultLog: aFaultLog() })
    const baseline = aJudgedRun(aVerdict(false), { path: { proxy: '172.30.0.3', inBurst: { '172.30.0.3': 40 }, atLoadEnd: { '172.30.0.3': 12 } } })

    expect(problems(faultRun, lagged(49.9))).toEqual([])
    expect(problems(faultRun, lagged(50))).toEqual(["the generator's schedule lag was 50.0 ms at p99, at or over the 50 ms limit for a fault run"])
    expect(problems(aJudgedRun(aVerdict(false)), lagged(20))).toEqual(["the generator's schedule lag was 20.0 ms at p99, at or over the 20 ms limit"])
    expect(problems(baseline, lagged(20))).toEqual(["the generator's schedule lag was 20.0 ms at p99, at or over the 20 ms limit"])
  })

  it('is one whose injector sent its fault off its schedule', () => {
    const faultLog = aFaultLog({ downtimes: [aDowntime({ killSentAt: 1250, killedAt: 1300 })] })

    expect(problems(aJudgedRun(aVerdict(false), { faultLog }), fine)).toEqual([
      'the injector sent the kill of szechuan-lab-worker-1 250 ms late, more than 20 ms',
    ])
    expect(problems(aJudgedRun(aVerdict(false), { faultLog: aFaultLog() }), fine)).toEqual([])
  })

  it("is one in which the client's balancer marked out an API that no fault took down, since then it didn't send what the run's fault alone would make it send", () => {
    const api = (counts: Partial<BalancerReading>): BalancerReading => ({ instance: 'szechuan-lab-api-1', failures: 0, checks: 0, markedOut: 0, ...counts })
    const firstOut = api({ failures: 2, checks: 3, markedOut: 1 })
    const secondOut = api({ instance: 'szechuan-lab-api-2', failures: 1, checks: 2, markedOut: 1 })
    const secondUntouched = api({ instance: 'szechuan-lab-api-2' })
    const firstKilled = aFaultLog({ fault: 'api-killed', downtimes: [aDowntime({ container: 'szechuan-lab-api-1' })] })
    const out = (instance: string, counts: string) => `the client's balancer marked ${instance} out though no fault took it down (${counts})`

    expect(problems(aJudgedRun(aVerdict(false), { balancer: [firstOut, secondUntouched] }), fine)).toEqual([
      out('szechuan-lab-api-1', 'marked out 1, failures 2, health checks 3'),
    ])
    expect(problems(aJudgedRun(aVerdict(false), { balancer: [api({}), secondUntouched] }), fine)).toEqual([])
    expect(problems(aJudgedRun(aVerdict(false), { faultLog: firstKilled, balancer: [firstOut, secondUntouched] }), fine)).toEqual([])
    expect(problems(aJudgedRun(aVerdict(false), { faultLog: firstKilled, balancer: [firstOut, secondOut] }), fine)).toEqual([
      out('szechuan-lab-api-2', 'marked out 1, failures 1, health checks 2'),
    ])
    expect(problems(aJudgedRun(aVerdict(false), { faultLog: aFaultLog(), balancer: [firstOut, secondUntouched] }), fine)).toEqual([
      out('szechuan-lab-api-1', 'marked out 1, failures 2, health checks 3'),
    ])
  })

  it('is one in which a system container started during the run without the fault injector, as a restart policy or a crash would make it', () => {
    const restarted = ['szechuan-lab-api-2 started at 2026-11-05T13:07:16.250Z, during the run and not by the fault injector']

    expect(problems(aJudgedRun(aVerdict(false), { restarted }), fine)).toEqual([`container ${restarted[0] ?? ''}`])
  })
})

describe("a run's generator output", () => {
  it("sums each API's balancer counts over the shards and names the API by its container, so a run says which API its client took out", () => {
    const shard = (...counts: [number, number, number][]): PromiseSettledResult<string> => ({
      status: 'fulfilled',
      value: JSON.stringify({
        records: [],
        balancer: counts.map(([failures, checks, markedOut], index) => ({ origin: `http://10.77.0.${String(21 + index)}:3150`, failures, checks, markedOut })),
        signedUp: [],
      }),
    })

    expect(generatorOutputs([shard([1, 2, 1], [0, 0, 0]), shard([2, 3, 1], [0, 0, 0])]).balancer).toEqual([
      { instance: 'szechuan-lab-api-1', failures: 3, checks: 5, markedOut: 2 },
      { instance: 'szechuan-lab-api-2', failures: 0, checks: 0, markedOut: 0 },
    ])
  })

  it("gathers the swarm's sign-ups from every shard, so the checker can tie those bots' holds to their accounts", () => {
    const balancer = [21, 22].map((last) => ({ origin: `http://10.77.0.${String(last)}:3150`, failures: 0, checks: 0, markedOut: 0 }))
    const shardWith = (signedUp: object[]): PromiseSettledResult<string> => ({
      status: 'fulfilled',
      value: JSON.stringify({ records: [], balancer, signedUp }),
    })

    expect([...generatorOutputs([shardWith([{ buyer: 200_030, accountId: 'a' }]), shardWith([{ buyer: 200_041, accountId: 'b' }])]).signedUp]).toEqual([
      [200_030, 'a'],
      [200_041, 'b'],
    ])
  })

  it("counts a shard that printed no balancer's counts, or none for an API of the run, as a failed shard, so a run can't pass the balancer's rule on counts that are missing", () => {
    const printed = (value: unknown): PromiseSettledResult<string> => ({ status: 'fulfilled', value: JSON.stringify(value) })
    const first = { origin: 'http://10.77.0.21:3150', failures: 0, checks: 0, markedOut: 0 }

    expect(generatorOutputs([printed([])]).failures).toHaveLength(1)
    expect(generatorOutputs([printed({ records: [], balancer: [], signedUp: [] })]).failures).toEqual([
      new Error("the generator printed no balancer's counts for szechuan-lab-api-1"),
    ])
    expect(generatorOutputs([printed({ records: [], balancer: [first], signedUp: [] })]).failures).toEqual([
      new Error("the generator printed no balancer's counts for szechuan-lab-api-2"),
    ])
  })
})

describe('a run whose violations coincide with steps of the clock', () => {
  const start = runStartMicros
  const committedEarly = committedBeforeTheStart(-400)
  const committedLate = committedAfterTheEnd(3000)

  it('is unusable, so it is tried again, instead of passing or sending the session back', () => {
    const verdict = { ...aVerdict(false), violations: [committedEarly] }
    const step = aClockStep(start, -1600)

    expect(verdictAsExpected(dropPlan('update', 2500, 1000), aJudgedRun(verdict, { steps: [step] }))).toBe(true)
    expect(problems(aJudgedRun(verdict, { steps: [step] }), fine)).toEqual([
      `a clock step of -1600 µs at ${new Date(step.to).toISOString()} explains 1 violation, the first schedule "reservation a committed before the start"`,
    ])
    expect(verdictAsExpected(dropPlan('update', 2500, 1000), aJudgedRun(verdict))).toBe(false)
    expect(problems(aJudgedRun(verdict), fine)).toEqual([])
  })

  it('names the steps that explain an overrun only together in one line', () => {
    const verdict = { ...aVerdict(false), violations: [committedLate] }
    const steps = [aClockStep(start - 5_000_000, 1500), aClockStep(start - 1_000_000, 1500)]
    const described = steps.map((step) => `1500 µs at ${new Date(step.to).toISOString()}`).join(' and ')

    expect(problems(aJudgedRun(verdict, { steps: steps }), fine)).toEqual([
      `clock steps of ${described} explain 1 violation, the first schedule "${committedLate.message}"`,
    ])
  })

  it('gives one line to a step that explains many violations, and keeps the first 20 of them with their count', () => {
    const many = Array.from({ length: 25 }, (_, index) => ({
      ...committedBeforeTheStart(-400 - index),
      message: `reservation ${String(index)} committed before the start`,
    }))
    const verdict = { ...aVerdict(false), violations: many }
    const step = aClockStep(start, -1600)

    expect(problems(aJudgedRun(verdict, { steps: [step] }), fine)).toEqual([
      `a clock step of -1600 µs at ${new Date(step.to).toISOString()} explains 25 violations, the first schedule "reservation 0 committed before the start"`,
    ])
    expect(reportedExplained(explainedBySteps(verdict, [step]))).toEqual({
      explained: 25,
      firstExplained: many.slice(0, 20).map((violation) => ({ violation, steps: [step] })),
    })
  })

  it("stays a wrong verdict when a step explains the reconciler's bound but not the pop nobody gave back", () => {
    const returnedAt = 1_793_930_267_500
    const popNotGivenBack: Violation = {
      invariant: 'I2',
      message: 'slot 1 was popped and not given back for 12.0 s, longer than a purchase may take',
      clockCauses: [{ kind: 'overrun', atMicros: returnedAt * 1000, byMicros: 5_010_000, withinMs: 7000, resolutionUs: 1000 }],
    }
    const pastTheReconciler: Violation = {
      invariant: 'I2',
      message: "slot 1 was out of the set for 12.0 s, longer than the reconciler's bound",
      clockCauses: [{ kind: 'overrun', atMicros: returnedAt * 1000, byMicros: 10_000, withinMs: 12_000, resolutionUs: 1000 }],
    }
    const verdict = { ...aVerdict(false), violations: [popNotGivenBack, pastTheReconciler] }
    const step = aClockStep(returnedAt * 1000 - 3_000_000, 9000)

    expect(explainedBySteps(verdict, [step])).toEqual([{ violation: pastTheReconciler, steps: [step] }])
    expect(verdictAsExpected(dropPlan('redis', 2500, 1000), aJudgedRun(verdict, { steps: [step] }))).toBe(false)
  })

  it('leaves a violation that compares no clock readings to the verdict, whatever the steps', () => {
    const verdict = aVerdict(true)
    const steps = [aClockStep(start, -5000)]

    expect(explainedBySteps(verdict, steps)).toEqual([])
    expect(verdictAsExpected(dropPlan('update', 2500, 1000), aJudgedRun(verdict, { steps: steps }))).toBe(false)
  })
})

describe("a run's container logs", () => {
  const refusal = aRefusedWrite('reservations_expired_at_or_after_expiry')
  const timedOut = aTickFailure('canceling statement due to statement timeout')

  it('make the verdict wrong for every approach, naive too, when Postgres refused a write, since only code can trip a CHECK', () => {
    const refused = ['a write was refused by reservations_expired_at_or_after_expiry']

    expect(wrongBecause(judgedVerdict(dropPlan('update', 2500, 1000), aJudgedRun(aVerdict(false), { refusedWrites: [refusal] })))).toEqual(refused)
    expect(wrongBecause(judgedVerdict(dropPlan('naive', 2500, 1000), aJudgedRun(aVerdict(true), { refusedWrites: [refusal] })))).toEqual(refused)
    expect(wrongBecause(judgedVerdict(dropPlan('update', 2500, 1000), aJudgedRun(aVerdict(false), { tickFailures: [timedOut] })))).toEqual([])
  })

  it("name both causes when Postgres refused writes and the checker's verdict isn't the approach's, with every refusing constraint once, past the 20 writes the report keeps too", () => {
    const refusals = [...Array.from({ length: 21 }, () => refusal), aRefusedWrite('reservations_confirmed_before_expiry')]
    const judged = judgedVerdict(dropPlan('update', 2500, 1000), aJudgedRun(aVerdict(true), { refusedWrites: refusals }))

    expect(judged).toEqual({
      verdictAsExpected: false,
      refusedConstraints: ['reservations_expired_at_or_after_expiry', 'reservations_confirmed_before_expiry'],
    })
    expect(wrongBecause(judged)).toEqual([
      'a write was refused by reservations_expired_at_or_after_expiry, reservations_confirmed_before_expiry',
      "it gave a verdict that isn't its approach's",
    ])
  })

  it('make the run unusable for a failed tick, one line for each worker, task and failure with its count', () => {
    const run = aJudgedRun(aVerdict(false), { tickFailures: [timedOut, timedOut, aTickFailure('Connection terminated unexpectedly', 'szechuan-lab-worker-2')] })

    expect(problems(run, fine)).toEqual([
      'szechuan-lab-worker-1 failed sweeping expired holds: canceling statement due to statement timeout (2 times)',
      'szechuan-lab-worker-2 failed sweeping expired holds: Connection terminated unexpectedly',
    ])
  })

  it('are reported with their counts and the first 20 of each', () => {
    const failures = Array.from({ length: 25 }, (_, index) => aTickFailure(`failure ${String(index)}`))
    const refusals = Array.from({ length: 21 }, () => refusal)

    expect(reportedLogs({ tickFailures: failures, refusedWrites: refusals })).toEqual({
      tickFailures: 25,
      firstTickFailures: failures.slice(0, 20),
      refusedWrites: 21,
      firstRefusedWrites: refusals.slice(0, 20),
    })
  })

  describe('of a finished run', () => {
    const started = { tickFailures: [], settledDrops: [], sweeps: [], linesRead: 16 }
    const checkpoint = { at: '2026-11-17T12:00:00.500000000Z', message: '2026-11-17 12:00:00.500 UTC [27] LOG:  checkpoint starting: immediate force wait' }
    const postgres = { refusedWrites: [refusal], checkpoints: [checkpoint], linesRead: 141 }

    it("judge it from every container, with how many lines each gave, and gather every worker's sweeps and Postgres's checkpoints", () => {
      const sweep = { at: '2026-11-17T12:00:01.000000001Z', spanMs: 1004, released: 12, tickMs: [3.4] }
      expect(
        readInFull({
          workers: {
            'szechuan-lab-worker-1': { tickFailures: [timedOut], settledDrops: [], sweeps: [sweep], linesRead: 18 },
            'szechuan-lab-worker-2': started,
          },
          postgres,
        }),
      ).toEqual({
        tickFailures: [timedOut],
        refusedWrites: [refusal],
        linesRead: { 'szechuan-lab-worker-1': 18, 'szechuan-lab-worker-2': 16, 'szechuan-lab-postgres': 141 },
        sweeps: { 'szechuan-lab-worker-1': [sweep], 'szechuan-lab-worker-2': [] },
        checkpoints: [checkpoint],
      })
    })

    it("takes a redis run's reconciler figures from whichever worker settled its drop, and can't judge the run when none logged it", () => {
      const settled = aSettledDrop({ worker: 'szechuan-lab-worker-2' })
      const keeping = { ...started, settledDrops: [settled] }
      expect(readInFull({ workers: { 'szechuan-lab-worker-1': started, 'szechuan-lab-worker-2': keeping }, postgres }, 1)).toMatchObject({
        reconciler: settled,
      })
      expect(readInFull({ workers: { 'szechuan-lab-worker-1': started, 'szechuan-lab-worker-2': keeping }, postgres })).not.toHaveProperty('reconciler')
      expect(readInFull({ workers: { 'szechuan-lab-worker-1': started, 'szechuan-lab-worker-2': keeping }, postgres }, 2)).toMatchObject({
        reconciler: 'no worker logged how the slots of drop 2 settled within 3000 ms of the drop settling',
      })
    })

    it("reads the logs again until the line for the drop shows, since Docker may get a worker's line after Postgres has the drop settled, and gives up after the wait", async () => {
      const settled = aSettledDrop()
      const later = { workers: { 'szechuan-lab-worker-1': { ...started, settledDrops: [settled] } }, postgres }
      const pending = [{ workers: { 'szechuan-lab-worker-1': started }, postgres }, later]
      expect(
        await untilLogged(
          () => Promise.resolve(pending.shift() ?? later),
          (logs) => loggedSettling(logs, 1),
        ),
      ).toBe(later)
      expect(pending).toEqual([])
      const never = { workers: { 'szechuan-lab-worker-1': started }, postgres }
      expect(
        await untilLogged(
          () => Promise.resolve(never),
          (logs) => loggedSettling(logs, 1),
          300,
        ),
      ).toBe(never)
    })

    it('has every worker swept since a time once each logged a window that closed after it', () => {
      const window = (at: string) => ({ at, spanMs: 1000, released: 0, tickMs: [0.5] })
      const settledAt = Date.parse('2026-11-17T12:00:01.000Z')
      const logs = (closedAt: string) => ({
        workers: {
          'szechuan-lab-worker-1': { ...started, sweeps: [window('2026-11-17T12:00:01.500000000Z')] },
          'szechuan-lab-worker-2': { ...started, sweeps: [window(closedAt)] },
        },
        postgres,
      })

      expect(sweptSince(logs('2026-11-17T12:00:01.000500000Z'), settledAt)).toBe(true)
      expect(sweptSince(logs('2026-11-17T12:00:01.000000000Z'), settledAt)).toBe(false)
      expect(sweptSince(logs('2026-11-17T12:00:00.900000000Z'), settledAt)).toBe(false)
    })

    it("can't judge it when a log could not be read", () => {
      expect(() =>
        readInFull({ workers: { 'szechuan-lab-worker-1': started, 'szechuan-lab-worker-2': 'could not be read: Error: No such container' }, postgres }),
      ).toThrow("the run can't be judged without every container's log")
      expect(() => readInFull({ workers: { 'szechuan-lab-worker-1': started }, postgres: 'could not be read: Error: No such container' })).toThrow(
        "the run can't be judged without every container's log",
      )
    })

    it("can't judge it from a worker that logged nothing, since a finished run's workers passed their health check and a healthy worker has always logged its start", () => {
      expect(() =>
        readInFull({
          workers: { 'szechuan-lab-worker-1': started, 'szechuan-lab-worker-2': { tickFailures: [], settledDrops: [], sweeps: [], linesRead: 0 } },
          postgres,
        }),
      ).toThrow("the run can't be judged, since szechuan-lab-worker-2 logged nothing")
    })

    it("can't judge it from an empty Postgres slice, since every run's checkpoint is logged, so a read that got nothing can't pass for nothing refused", () => {
      expect(() => readInFull({ workers: { 'szechuan-lab-worker-1': started }, postgres: { refusedWrites: [], checkpoints: [], linesRead: 0 } })).toThrow(
        "the run can't be judged, since szechuan-lab-postgres logged nothing",
      )
    })
  })
})
