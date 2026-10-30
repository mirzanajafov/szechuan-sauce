import { describe, expect, it } from 'vitest'
import { namedLoops, poolPasses } from '../src/e0/rules.ts'

const aStep = (worstQueueWaitP99Ms: number, failures = 0) => ({
  vcpus: 4,
  rate: 8000,
  worstScheduleLagP99Ms: 5,
  worstDispatchP50Ms: 0.3,
  worstQueueWaitP99Ms,
  failures,
})

describe('the planted Windows load', () => {
  it('counts a loop only when the quiet rule names it and it uses half a core, so a lighter Node process cannot stand in for one', () => {
    const processes = [
      { name: 'node', percentOfMachine: 6.2 },
      { name: 'node#1', percentOfMachine: 6.1 },
      { name: 'node#2', percentOfMachine: 1.5 },
      { name: 'vmmemWSL', percentOfMachine: 20 },
      { name: 'nodemon', percentOfMachine: 6 },
    ]

    expect(namedLoops(processes, 16)).toBe(2)
  })
})

describe('the proxy pool', () => {
  it('passes 256 when no request waited a millisecond for a connection and none failed', () => {
    expect(poolPasses(aStep(0.02))).toBe(true)
    expect(poolPasses(aStep(1))).toBe(false)
    expect(poolPasses(aStep(0.02, 1))).toBe(false)
  })
})
