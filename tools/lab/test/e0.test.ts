import { describe, expect, it } from 'vitest'
import { claimMeans, namedLoops, poolPasses, queueWalMeans } from '../src/e0/rules.ts'
import { aGeneratorStep } from './builders.ts'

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
  it('passes 256 when no request waited a millisecond for a connection and none failed', () => {
    expect(poolPasses(aGeneratorStep({ worstQueueWaitP99Ms: 0.02 }))).toBe(true)
    expect(poolPasses(aGeneratorStep({ worstQueueWaitP99Ms: 1 }))).toBe(false)
    expect(poolPasses(aGeneratorStep({ failures: 1 }))).toBe(false)
  })
})

describe("queue's WAL levels", () => {
  it('gives each level the mean of its two cells, so ABBA order cancels a drift through the four', () => {
    const runs = [
      { walLevel: 'replica' as const, achieved: 3600, p50Ms: 900 },
      { walLevel: 'logical' as const, achieved: 3500, p50Ms: 1000 },
      { walLevel: 'logical' as const, achieved: 3400, p50Ms: 1100 },
      { walLevel: 'replica' as const, achieved: 3500, p50Ms: 950 },
    ]
    expect(queueWalMeans(runs, 'replica')).toEqual({ achieved: 3550, p50Ms: 925 })
    expect(queueWalMeans(runs, 'logical')).toEqual({ achieved: 3450, p50Ms: 1050 })
  })
})

describe("the claim script's appendfsync", () => {
  it('gives each setting the means of its closed loop and its round trip', () => {
    const load = (claimsPerSecond: number, p50Ms: number, p99Ms: number) => ({ claimsPerSecond, p50Ms, p99Ms })
    const runs = [
      { appendfsync: 'everysec' as const, closedLoop: load(40_000, 1, 2), roundTrip: load(5000, 0.2, 0.4) },
      { appendfsync: 'always' as const, closedLoop: load(20_000, 2, 4), roundTrip: load(300, 3, 6) },
      { appendfsync: 'always' as const, closedLoop: load(22_000, 2.2, 4.4), roundTrip: load(320, 3.2, 6.2) },
      { appendfsync: 'everysec' as const, closedLoop: load(42_000, 1.2, 2.2), roundTrip: load(5200, 0.2, 0.4) },
    ]
    expect(claimMeans(runs, 'everysec')).toEqual({ closedLoop: load(41_000, 1.1, 2.1), roundTrip: load(5100, 0.2, 0.4) })
    expect(claimMeans(runs, 'always')).toEqual({ closedLoop: load(21_000, 2.1, 4.2), roundTrip: load(310, 3.1, 6.1) })
  })
})
