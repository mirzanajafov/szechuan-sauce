import { describe, expect, it } from 'vitest'
import { faultTimesMs, timesFit } from '../src/injection.ts'
import { healthTargets, killsOf, probeStartsAfterMs } from '../src/kills.ts'

describe('the kills of a fault', () => {
  it('kill the first API at start + 0.3 s', () => {
    expect(killsOf('api-killed', 'update')).toEqual([
      { afterStartMs: 300, victim: { kind: 'container', name: 'szechuan-lab-api-1', url: 'http://10.77.0.21:3150/health' } },
    ])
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
        { afterStartMs: 1000, victim: { kind: 'container', name: 'szechuan-lab-worker-1', url: 'http://10.77.0.31:3151/health' } },
        { afterStartMs: 12_000, victim: { kind: 'container', name: 'szechuan-lab-worker-2', url: 'http://10.77.0.32:3151/health' } },
      ])
    }
  })

  it("watch only the API an API kill takes down, the workers a counter approach's kills name, and every worker when the victim is whichever holds the drop's lock", () => {
    expect(healthTargets('api-killed', 'queue', 3)).toEqual([{ name: 'szechuan-lab-api-1', url: 'http://10.77.0.21:3150/health' }])
    expect(healthTargets('worker-killed', 'update', 3)).toEqual([
      { name: 'szechuan-lab-worker-1', url: 'http://10.77.0.31:3151/health' },
      { name: 'szechuan-lab-worker-2', url: 'http://10.77.0.32:3151/health' },
    ])
    expect(healthTargets('worker-killed', 'redis', 3)).toEqual([
      { name: 'szechuan-lab-worker-1', url: 'http://10.77.0.31:3151/health' },
      { name: 'szechuan-lab-worker-2', url: 'http://10.77.0.32:3151/health' },
      { name: 'szechuan-lab-worker-3', url: 'http://10.77.0.33:3151/health' },
    ])
  })

  it('start the health probe a second after the first kill, past the burst and the stall it causes, and well before the restart', () => {
    expect(probeStartsAfterMs(faultTimesMs('api-killed'))).toBe(1300)
    expect(probeStartsAfterMs(faultTimesMs('worker-killed'))).toBe(2000)
    expect(probeStartsAfterMs([7400, 13_900])).toBe(8400)
  })

  it("refuses drawn times that don't fit the fault: another count, times out of order or not whole milliseconds after the start", () => {
    expect(faultTimesMs('worker-killed', [300, 9000])).toEqual([300, 9000])
    expect(() => faultTimesMs('worker-killed', [9000, 300])).toThrow('ascending')
    expect(() => faultTimesMs('worker-killed', [300])).toThrow('takes 2')
    expect(() => faultTimesMs('api-killed', [300, 400])).toThrow('takes 1')
    expect(timesFit('redis-wiped', [-1])).toBe(false)
    expect(timesFit('postgres-slowed', [200.5])).toBe(false)
    expect(timesFit('worker-killed', [300, 300])).toBe(false)
  })

  it('kill at the times a campaign drew, with the same victims as at the fixed times', () => {
    expect(killsOf('worker-killed', 'update', [2345, 9876])).toEqual([
      { afterStartMs: 2345, victim: { kind: 'container', name: 'szechuan-lab-worker-1', url: 'http://10.77.0.31:3151/health' } },
      { afterStartMs: 9876, victim: { kind: 'container', name: 'szechuan-lab-worker-2', url: 'http://10.77.0.32:3151/health' } },
    ])
    expect(killsOf('api-killed', 'redis', [14_000])).toEqual([
      { afterStartMs: 14_000, victim: { kind: 'container', name: 'szechuan-lab-api-1', url: 'http://10.77.0.21:3150/health' } },
    ])
  })
})
