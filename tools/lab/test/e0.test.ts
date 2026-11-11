import { describe, expect, it } from 'vitest'
import { abba, levelMeans, namedLoops, poolPasses } from '../src/e0/rules.ts'
import type { ClockReference } from '../src/quiet.ts'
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
