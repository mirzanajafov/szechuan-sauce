import { describe, expect, it } from 'vitest'
import { healthTargets, killsOf } from '../src/kills.ts'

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

  it("watch the health of the API an API kill takes down, and of both workers for a worker kill, whichever of them holds the drop's lock", () => {
    expect(healthTargets('api-killed')).toEqual([{ name: 'szechuan-lab-api-1', url: 'http://10.77.0.21:3150/health' }])
    expect(healthTargets('worker-killed')).toEqual([
      { name: 'szechuan-lab-worker-1', url: 'http://10.77.0.31:3151/health' },
      { name: 'szechuan-lab-worker-2', url: 'http://10.77.0.32:3151/health' },
    ])
  })
})
