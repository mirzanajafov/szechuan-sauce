import { describe, expect, it } from 'vitest'
import { g3Report } from '../src/e0/g3.ts'
import { abba, levelMeans, namedLoops, poolPasses, walBytesPerPurchase } from '../src/e0/rules.ts'
import type { K6Run } from '../src/k6.ts'
import type { ClockReference } from '../src/quiet.ts'
import type { RateRun } from '../src/rate-run.ts'
import { aGeneratorStep, aRecord, queued } from './builders.ts'

describe('the planted Windows load', () => {
  it('counts a loop only when the quiet rule names its process and it uses half a core, so another Node process cannot stand in for one', () => {
    const processes = [
      { name: 'node', pid: 11, percentOfMachine: 6.2 },
      { name: 'node#1', pid: 12, percentOfMachine: 6.1 },
      { name: 'node#2', pid: 13, percentOfMachine: 1.5 },
      { name: 'node#3', pid: 99, percentOfMachine: 6.3 },
      { name: 'vmmemWSL', pid: 14, percentOfMachine: 20 },
    ]

    expect(namedLoops(processes, [11, 12, 13, 14], 16)).toBe(2)
  })
})

describe('the proxy pool', () => {
  it('passes 256 when no request waited a millisecond for a connection, none failed and the balancer marked no instance out', () => {
    expect(poolPasses(aGeneratorStep({ worstQueueWaitP99Ms: 0.02 }))).toBe(true)
    expect(poolPasses(aGeneratorStep({ worstQueueWaitP99Ms: 1 }))).toBe(false)
    expect(poolPasses(aGeneratorStep({ failures: 1 }))).toBe(false)
    expect(poolPasses(aGeneratorStep({ markedOut: 1, healthChecks: 2 }))).toBe(false)
  })
})

describe('G3', () => {
  const k6 = (medianMs: number): K6Run => ({ medianMs, p99Ms: 1.2, failed: 0, dropped: 0 })
  const run = (overrides: Partial<RateRun> = {}): RateRun => ({
    medianMs: 0.6,
    failures: 0,
    scheduleLagP99Ms: 2,
    queueWaitP99Ms: 0.02,
    markedOut: 0,
    healthChecks: 0,
    records: [],
    ...overrides,
  })
  const stall = run({ records: Array.from({ length: 280 }, (_, index): [number, number] => [index, 1000 + (index % 50)]) })
  const constantRate = (k6MedianMs: number, oursMedianMs: number) => g3Report('/drops/1', k6(k6MedianMs), run({ medianMs: oursMedianMs }), stall).constantRate

  it("passes only when the generator's balancer kept the API in turn through the constant-rate run and the planted stall", () => {
    expect(g3Report('/drops/1', k6(0.6), run(), stall).passes).toBe(true)
    expect(g3Report('/drops/1', k6(0.6), run({ markedOut: 1, healthChecks: 2 }), stall).passes).toBe(false)
    expect(g3Report('/drops/1', k6(0.6), run(), { ...stall, markedOut: 1, healthChecks: 1 }).passes).toBe(false)
  })

  it("lets a sub-millisecond median sit up to 0.15 ms from k6's on either side, what 10% allowed when the rule was set, and no further", () => {
    expect(constantRate(0.524, 0.664)).toMatchObject({ allowedGapMs: 0.15, passes: true })
    expect(constantRate(0.524, 0.384).passes).toBe(true)
    expect(constantRate(0.524, 0.684).passes).toBe(false)
    expect(constantRate(0.524, 0.364).passes).toBe(false)
  })

  it("holds a median over 1.5 ms to 10% of k6's, so the floor never loosens the rule for a slower endpoint", () => {
    expect(constantRate(2, 2.19).allowedGapMs).toBeCloseTo(0.2)
    expect(constantRate(2, 2.19).passes).toBe(true)
    expect(constantRate(2, 2.21).passes).toBe(false)
  })
})

describe('an ABBA comparison', () => {
  it("runs A, B, B, A and holds the last three to the first one's clock only when the first was quiet", async () => {
    const steps: [string, string | null][] = []
    const step = (noise: string[]) => (level: string, reference: { from: string } | null) => {
      steps.push([level, reference?.from ?? null])
      return Promise.resolve({ level, noise, clock: 140 })
    }
    expect((await abba('replica', 'logical', 'the first cell', step([]))).map(({ level }) => level)).toEqual(['replica', 'logical', 'logical', 'replica'])
    expect(steps).toEqual([
      ['replica', null],
      ['logical', 'the first cell'],
      ['logical', 'the first cell'],
      ['replica', 'the first cell'],
    ])
    steps.length = 0
    await abba('everysec', 'always', 'the first cell', step(['Windows outside the VM averaged 13.0% of the machine']))
    expect(steps.map(([, from]) => from)).toEqual([null, null, null, null])
  })

  it('holds no step to a clock when the levels themselves set the clock', async () => {
    const references: (ClockReference | null)[] = []
    await abba('everysec', 'always', null, (level, reference) => {
      references.push(reference)
      return Promise.resolve({ level, noise: [], clock: 140 })
    })
    expect(references).toEqual([null, null, null, null])
  })

  it('gives each level the mean of its two steps for every number it names', () => {
    const steps = [
      { level: 'replica', achieved: 3600, p50Ms: 900 },
      { level: 'logical', achieved: 3500, p50Ms: 1000 },
      { level: 'logical', achieved: 3400, p50Ms: 1100 },
      { level: 'replica', achieved: 3500, p50Ms: 950 },
    ]
    const numbers = { achieved: (step: (typeof steps)[number]) => step.achieved, p50Ms: (step: (typeof steps)[number]) => step.p50Ms }
    expect(levelMeans(steps, (step) => step.level === 'replica', numbers)).toEqual({ achieved: 3550, p50Ms: 925 })
    expect(levelMeans(steps, (step) => step.level === 'logical', numbers)).toEqual({ achieved: 3450, p50Ms: 1050 })
  })
})

describe("queue's WAL levels", () => {
  const aCell = (loadWalBytes: number | null, holds: number, queuedToo = 0) => ({
    loadWalBytes,
    records: [...Array.from({ length: holds }, (_, buyer) => aRecord({ buyer })), ...Array.from({ length: queuedToo }, (_, buyer) => queued(holds + buyer))],
  })

  it('divides the WAL written during the load by the purchases held in it, so a cell that sold a little more does not look costlier', () => {
    expect(walBytesPerPurchase(aCell(1_400_000, 1000))).toBe(1400)
    expect(walBytesPerPurchase(aCell(1_470_000, 1050))).toBe(1400)
    expect(walBytesPerPurchase(aCell(1_400_000, 1000, 40))).toBe(1400)
  })

  it('decides each level on the mean of its two cells per purchase', () => {
    const cells = [
      { walLevel: 'replica', ...aCell(1_360_000, 1000) },
      { walLevel: 'logical', ...aCell(1_430_000, 1000) },
      { walLevel: 'logical', ...aCell(1_470_000, 1050) },
      { walLevel: 'replica', ...aCell(1_344_000, 960) },
    ]
    const perPurchase = { walBytesPerPurchase }
    expect(levelMeans(cells, (cell) => cell.walLevel === 'replica', perPurchase)).toEqual({ walBytesPerPurchase: 1380 })
    expect(levelMeans(cells, (cell) => cell.walLevel === 'logical', perPurchase)).toEqual({ walBytesPerPurchase: 1415 })
  })

  it("has no figure for a cell whose WAL counters can't be compared across its load, as after a restart or a reset", () => {
    expect(walBytesPerPurchase(aCell(null, 1000))).toBeNull()
  })

  it('has no figure for a cell that held nothing, so its level gets no mean instead of an infinite one', () => {
    const heldNothing = aCell(900_000, 0, 40)
    expect(walBytesPerPurchase(heldNothing)).toBeNull()
    expect(levelMeans([aCell(1_360_000, 1000), heldNothing], () => true, { walBytesPerPurchase, requests: (cell) => cell.records.length })).toEqual({
      walBytesPerPurchase: null,
      requests: 520,
    })
  })
})
