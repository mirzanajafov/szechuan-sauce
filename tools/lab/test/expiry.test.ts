import { describe, expect, it } from 'vitest'
import { sweptLine } from '../../../apps/api/src/reservations/sweep-tally.ts'
import { parseSweeps } from '../src/container-logs.ts'
import { expiryOf } from '../src/expiry.ts'

const lateness = { count: 4, p50Ms: 80, p99Ms: 190, maxMs: 190 }
const drop = { startedAt: Date.parse('2026-11-17T12:00:00.500Z'), endedAt: Date.parse('2026-11-17T12:00:03.500Z') }
const sweptAt = (second: number, window: { spanMs: number; released: number; tickMs: number[] }) =>
  `2026-11-17T12:00:0${String(second)}.000000001Z [Nest] 1  - 11/17/2026, 12:00:0${String(second)} PM     LOG [ExpirySweeper] ${sweptLine(window)}`

describe('the expiry of a run with a sweep interval of its own', () => {
  it("gives each worker's ticks a second, busy share and tick times over the drop, and counts what every window released", () => {
    const sweeps = {
      'szechuan-lab-worker-1': parseSweeps([
        sweptAt(0, { spanMs: 1000, released: 0, tickMs: [9, 9] }),
        sweptAt(1, { spanMs: 1000, released: 1, tickMs: [1, 2, 3, 4] }),
        sweptAt(2, { spanMs: 1000, released: 2, tickMs: [5, 6, 7, 8] }),
        sweptAt(4, { spanMs: 1000, released: 0, tickMs: [9] }),
      ]),
      'szechuan-lab-worker-2': parseSweeps([sweptAt(3, { spanMs: 500, released: 1, tickMs: [10] })]),
    }

    expect(expiryOf(lateness, sweeps, drop)).toEqual({
      lateness,
      released: 4,
      workers: {
        'szechuan-lab-worker-1': { ticksPerSecond: 4, busyShare: 0.018, tickP50Ms: 4, tickP99Ms: 8 },
        'szechuan-lab-worker-2': { ticksPerSecond: 2, busyShare: 0.02, tickP50Ms: 10, tickP99Ms: 10 },
      },
    })
  })

  it('has no cost for a worker that logged no window during the drop', () => {
    const sweeps = { 'szechuan-lab-worker-1': parseSweeps([sweptAt(4, { spanMs: 1000, released: 4, tickMs: [1] })]), 'szechuan-lab-worker-2': [] }

    expect(expiryOf(lateness, sweeps, drop)).toEqual({ lateness, released: 4, workers: { 'szechuan-lab-worker-1': null, 'szechuan-lab-worker-2': null } })
  })
})
