import { describe, expect, it } from 'vitest'
import { kindName, pathsOf, pathTable, type RunRead } from '../src/campaign/paths.ts'
import { campaignRun, kindOf, kinds } from '../src/campaign/plan.ts'
import { type CampaignLine, type CampaignRecord, isFinding, judgedLine, newRecord, nextIndex, recordFrom } from '../src/campaign/record.ts'
import { dropPlan } from '../src/runs.ts'
import {
  aClockStep,
  aDowntime,
  aFaultLog,
  aJudgedRun,
  aLinkChange,
  aRecord,
  aRedisOutage,
  aSettledDrop,
  aSlowdown,
  aVerdict,
  committedBeforeTheStart,
  runStartMicros,
} from './builders.ts'

const aRunRead = (overrides: Partial<RunRead> = {}): RunRead => ({
  verdict: { ...aVerdict(false), soldOutAt: new Date(4000) },
  endedAt: 20_000,
  settledAt: 30_000,
  records: [],
  ...overrides,
})

const aLine = (index: number, overrides: Partial<CampaignLine> = {}): CampaignLine => ({
  index,
  runSeed: 7,
  kind: kindOf(index),
  faultAtMs: [300],
  database: `szechuan_run_${String(index)}`,
  verdict: { violations: 0, explainedByClockSteps: 0, maxOversell: 0, unsold: 0, stuck: 0, unknownOutcomes: 0 },
  wrong: [],
  problems: [],
  paths: ['in the sell-out'],
  ...overrides,
})

describe('the campaign plan', () => {
  it('turns 19 kinds, the five correct approaches each with an API kill, a worker kill and the slow link, then redis restarted four ways', () => {
    expect(kinds.map(kindName)).toEqual([
      ...['update', 'for_update', 'optimistic', 'redis', 'queue'].flatMap((approach) => [
        `${approach} api-killed`,
        `${approach} worker-killed`,
        `${approach} postgres-slowed`,
      ]),
      'redis redis-restarted',
      'redis redis-killed',
      'redis redis-tail-lost',
      'redis redis-wiped',
    ])
    expect(kindOf(19)).toEqual(kindOf(0))
    const runsPerKind = Map.groupBy(
      Array.from({ length: 200 }, (_, index) => kindName(kindOf(index))),
      (name) => name,
    )
    expect([...runsPerKind.values()].map((runs) => runs.length)).toEqual([...Array<number>(10).fill(11), ...Array<number>(9).fill(10)])
  })

  it('draws the same plan from the same seed and index, and other times from another seed', () => {
    expect(campaignRun(7, 42)).toEqual(campaignRun(7, 42))
    expect(campaignRun(8, 42).plan.faultAtMs).not.toEqual(campaignRun(7, 42).plan.faultAtMs)
    expect(campaignRun(7, 42).runSeed).not.toBe(campaignRun(7, 43).runSeed)
  })

  it("draws every time inside its range, and every other run of a kind whose sell-out is short inside that sell-out's p50", () => {
    const sellOutP50Ms: Record<string, number | undefined> = { update: 4493, redis: 594, queue: 416 }
    for (const seed of [1, 2, 3, 977]) {
      for (let index = 0; index < 200; index += 1) {
        const { kind, plan } = campaignRun(seed, index)
        const inTheSellOut = Math.floor(index / 19) % 2 === 0 ? sellOutP50Ms[kind.approach] : undefined
        const [first = -1, ...later] = plan.faultAtMs ?? []
        expect(Number.isInteger(first) && first >= 0).toBe(true)
        expect(plan).toMatchObject({ kind: 'drop', approach: kind.approach, burst: 10_000, stock: 1000, fault: kind.fault })
        expect(plan.proxied === true).toBe(kind.fault === 'postgres-slowed')
        if (kind.fault === 'worker-killed') {
          expect(first).toBeLessThanOrEqual(inTheSellOut ?? 8000)
          expect(later).toHaveLength(1)
          const gap = (later[0] ?? 0) - first
          expect(gap >= 7000 && gap <= 10_000).toBe(true)
        } else {
          expect(first).toBeLessThanOrEqual(inTheSellOut ?? 15_000)
          expect(later).toHaveLength(0)
        }
      }
    }
  })

  it('reaches past the sell-out in the odd runs of a kind whose sell-out is short', () => {
    const odd = Array.from({ length: 5 }, (_, round) => campaignRun(11, 19 * (2 * round + 1) + 13).plan.faultAtMs?.[0] ?? 0)
    expect(Math.max(...odd)).toBeGreaterThan(416)
  })
})

describe('the paths a run hit', () => {
  const workerKill = { approach: 'update', fault: 'worker-killed' } as const

  it('places each kill by its landing against the sell-out, the end and the settling, and a kill that never landed as such', () => {
    const killedAt = (...times: (number | null)[]) => aFaultLog({ downtimes: times.map((at) => aDowntime({ killedAt: at })) })
    expect(pathsOf(workerKill, aRunRead({ faultLog: killedAt(1000, 12_000) }))).toEqual(['in the sell-out', 'after the sell-out'])
    expect(pathsOf(workerKill, aRunRead({ faultLog: killedAt(25_000, 31_000) }))).toEqual(['while settling', 'after settling'])
    expect(pathsOf(workerKill, aRunRead({ faultLog: aFaultLog({ downtimes: [], failure: 'no worker held the lock' }) }))).toEqual([
      'never landed',
      'never landed',
    ])
    expect(pathsOf(workerKill, aRunRead({ faultLog: killedAt(9000, null), verdict: aVerdict(false) }))).toEqual(['in the sell-out', 'never landed'])
  })

  it("counts an API kill with purchases in flight, buyers left without a final answer, and under redis the settle line's orphans", () => {
    const killed = aFaultLog({ fault: 'api-killed', downtimes: [aDowntime({ container: 'szechuan-lab-api-1', killedAt: 2000 })] })
    const run = aRunRead({
      faultLog: killed,
      records: [aRecord({ sentAt: 1990, endedAt: 2100 })],
      verdict: { ...aVerdict(false), soldOutAt: new Date(4000), unknownOutcomes: 3 },
      reconciler: aSettledDrop({ orphans: { givenBack: 2, foundHeld: 1 } }),
    })
    expect(pathsOf({ approach: 'redis', fault: 'api-killed' }, run)).toEqual([
      'in the sell-out',
      'purchases in flight at the kill',
      'buyers left without a final answer',
      'orphans given back by the reconciler',
      'orphans found held',
    ])
    expect(pathsOf({ approach: 'update', fault: 'api-killed' }, aRunRead({ faultLog: killed, records: [aRecord({ sentAt: 2010, endedAt: 2100 })] }))).toEqual([
      'in the sell-out',
    ])
    expect(pathsOf({ approach: 'redis', fault: 'api-killed' }, aRunRead({ faultLog: killed, reconciler: 'no worker logged how the slots settled' }))).toEqual([
      'in the sell-out',
      'no settle line',
    ])
  })

  it('reads each keeper kill as in a statement or between them, and taken over before the restart or not', () => {
    const faultLog = aFaultLog({
      downtimes: [
        aDowntime({ killedAt: 1000, keeper: { pid: 1, statementRunning: true, takenOverAfterMs: 190 } }),
        aDowntime({ killedAt: 12_000, keeper: { pid: 2, statementRunning: false, takenOverAfterMs: null } }),
      ],
    })
    expect(pathsOf({ approach: 'queue', fault: 'worker-killed' }, aRunRead({ faultLog }))).toEqual([
      'in the sell-out',
      'after the sell-out',
      'the keeper was in a statement',
      'taken over before the restart',
      'between statements',
      'not taken over before the restart',
    ])
  })

  it('tells a sell-out inside the slowed window from one outside it', () => {
    const slowed = { approach: 'for_update', fault: 'postgres-slowed' } as const
    const slowedFrom = (at: number) =>
      aFaultLog({
        fault: 'postgres-slowed',
        downtimes: [],
        slowdown: aSlowdown({ slowed: aLinkChange({ answeredAt: at }), restored: aLinkChange({ answeredAt: at + 10_000 }) }),
      })
    expect(pathsOf(slowed, aRunRead({ faultLog: slowedFrom(230) }))).toEqual(['in the sell-out', 'sold out inside the slowed window'])
    expect(pathsOf(slowed, aRunRead({ faultLog: slowedFrom(5000) }))).toEqual(['after the sell-out', 'sold out outside it'])
    expect(pathsOf({ approach: 'optimistic', fault: 'postgres-slowed' }, aRunRead({ faultLog: slowedFrom(5000), verdict: aVerdict(false) }))).toEqual([
      'in the sell-out',
      'never sold out',
    ])
  })

  it("counts a restart's settle line, its slot conflicts and a cut that lost writes, and a stop that never came as never landed", () => {
    const cut = { cutBackTo: 0, lostWindowMs: 1000, firstLostWriteAt: 450, lostWritesMs: 70, sizeBefore: 900, target: 600, sizeAfter: 600 }
    const tailLost = { approach: 'redis', fault: 'redis-tail-lost' } as const
    const outage = (overrides: Parameters<typeof aRedisOutage>[0]) => aFaultLog({ fault: 'redis-tail-lost', downtimes: [], outage: aRedisOutage(overrides) })
    expect(pathsOf(tailLost, aRunRead({ faultLog: outage({ cut }), reconciler: aSettledDrop({ conflicts: 1 }) }))).toEqual([
      'in the sell-out',
      'slot conflicts at settling',
      'the cut lost writes',
    ])
    expect(pathsOf(tailLost, aRunRead({ faultLog: outage({ stoppedAt: null, cut: null }) }))).toEqual(['never landed', 'no settle line'])
    expect(pathsOf(tailLost, aRunRead({ faultLog: outage({ stopSentAt: 3990, stoppedAt: 4010 }), reconciler: aSettledDrop() }))).toEqual(['after the sell-out'])
  })

  it('lists every path of every kind with the ones no run hit at 0, and adds up the ones runs hit', () => {
    const table = pathTable([
      { kind: kindOf(0), paths: ['in the sell-out', 'purchases in flight at the kill'] },
      { kind: kindOf(19), paths: ['after the sell-out', 'purchases in flight at the kill'] },
    ])
    expect(Object.keys(table)).toEqual(kinds.map(kindName))
    expect(table['update api-killed']).toEqual({
      'in the sell-out': 1,
      'after the sell-out': 1,
      'while settling': 0,
      'after settling': 0,
      'never landed': 0,
      'purchases in flight at the kill': 2,
      'buyers left without a final answer': 0,
    })
    expect(table['redis redis-tail-lost']).toMatchObject({ 'the cut lost writes': 0, 'slot conflicts at settling': 0, 'no settle line': 0 })
    expect(table['update worker-killed']).toEqual({
      'in the sell-out': 0,
      'after the sell-out': 0,
      'while settling': 0,
      'after settling': 0,
      'never landed': 0,
    })
  })
})

describe("a campaign run's verdict", () => {
  const plan = dropPlan('update', 10_000, 1000)

  it('is clean and resumable when a clock step explains its only violation, and counts that violation on the line', () => {
    const verdict = { ...aVerdict(false), violations: [committedBeforeTheStart(-400)] }
    const judged = judgedLine(plan, aJudgedRun(verdict, { steps: [aClockStep(runStartMicros, -1600)] }))
    expect(judged.wrong).toEqual([])
    expect(judged.verdict).toMatchObject({ violations: 1, explainedByClockSteps: 1 })
    expect(isFinding(judged)).toBe(false)
    expect(nextIndex({ ...newRecord(7, 'abc1234'), lines: [aLine(0, judged)] }, 'abc1234')).toBe(1)
  })

  it('is a finding with one violation no clock step explains, and the campaign never resumes past it', () => {
    const judged = judgedLine(plan, aJudgedRun(aVerdict(true)))
    expect(judged.wrong).toEqual(["it gave a verdict that isn't its approach's"])
    expect(judged.verdict).toMatchObject({ violations: 1, explainedByClockSteps: 0 })
    expect(isFinding(judged)).toBe(true)
    expect(() => nextIndex({ ...newRecord(7, 'abc1234'), lines: [aLine(0, judged)] }, 'abc1234')).toThrow('a finding')
  })
})

describe("the campaign's record", () => {
  const record: CampaignRecord = {
    ...newRecord(7, 'abc1234'),
    lines: [aLine(0), aLine(1, { verdict: { violations: 0, explainedByClockSteps: 0, maxOversell: 0, unsold: 2, stuck: null, unknownOutcomes: null } })],
    pauses: [{ startedAt: '2026-11-18T05:00:00.000Z', endedAt: null, because: ['5100 MB of memory free, under 6500'] }],
    throws: [{ index: 2, at: '2026-11-18T05:10:00.000Z', error: 'Error: Docker stalled', runsAgain: true }],
  }

  it('reads back a record as it was written', () => {
    expect(recordFrom(JSON.parse(JSON.stringify(record)))).toEqual(record)
    expect(() => recordFrom({ ...record, lines: [{ ...aLine(0), paths: [1] }] })).toThrow('paths')
  })

  it('resumes after its last run, at the commit it ran at only, and never after a finding', () => {
    expect(nextIndex(newRecord(7, 'abc1234'), 'abc1234')).toBe(0)
    expect(nextIndex(record, 'abc1234')).toBe(2)
    expect(() => nextIndex(record, 'def5678')).toThrow('ran at abc1234')
    expect(() => nextIndex({ ...record, lines: [aLine(0, { wrong: ["it gave a verdict that isn't its approach's"] })] }, 'abc1234')).toThrow('a finding')
    expect(() => nextIndex({ ...record, lines: [aLine(1)] }, 'abc1234')).toThrow('run 1 where run 0 belongs')
  })
})
