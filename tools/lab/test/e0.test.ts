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
  it('gives each setting the means of its claims a second and its round trip', () => {
    const runs = [
      { appendfsync: 'everysec' as const, claimsPerSecond: 40_000, roundTripMs: 0.25 },
      { appendfsync: 'always' as const, claimsPerSecond: 20_000, roundTripMs: 3 },
      { appendfsync: 'always' as const, claimsPerSecond: 22_000, roundTripMs: 3.5 },
      { appendfsync: 'everysec' as const, claimsPerSecond: 42_000, roundTripMs: 0.75 },
    ]
    expect(claimMeans(runs, 'everysec')).toEqual({ claimsPerSecond: 41_000, roundTripMs: 0.5 })
    expect(claimMeans(runs, 'always')).toEqual({ claimsPerSecond: 21_000, roundTripMs: 3.25 })
  })
})
