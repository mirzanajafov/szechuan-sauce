import { describe, expect, it } from 'vitest'
import { namedLoops, poolPasses } from '../src/e0/rules.ts'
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
