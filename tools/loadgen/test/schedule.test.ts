import { describe, expect, it } from 'vitest'
import { seededRandom } from '../src/random.ts'
import { burstArrivals, constantArrivals, withEarlyArrivals } from '../src/schedule.ts'

describe('the schedule', () => {
  it('spreads the burst evenly over the second around the start, then adds a tail of a tenth over the next 30 s', () => {
    const arrivals = burstArrivals(1000, seededRandom(1))
    const burst = arrivals.slice(0, 1000)
    const tail = arrivals.slice(1000)

    expect(burst[0]).toBe(-499.5)
    expect(burst.at(-1)).toBe(499.5)
    expect(tail).toHaveLength(100)
    expect(Math.min(...tail)).toBeGreaterThanOrEqual(500)
    expect(Math.max(...tail)).toBeLessThan(30_500)
    expect(tail).toEqual([...tail].sort((a, b) => a - b))
  })

  it('is the same for the same seed, so every approach meets the same buyers', () => {
    expect(burstArrivals(500, seededRandom(7))).toEqual(burstArrivals(500, seededRandom(7)))
    expect(burstArrivals(500, seededRandom(7))).not.toEqual(burstArrivals(500, seededRandom(8)))
  })

  it('moves exactly the share of buyers, picked evenly through the order, to the midpoints of even slots over the open window, and leaves the rest as they were', () => {
    const offsets = [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100]

    expect(withEarlyArrivals(offsets, 0.5, 1000)).toEqual([0, -900, 20, -700, 40, -500, 60, -300, 80, -100, 100])
    expect(withEarlyArrivals(offsets, 0, 1000)).toEqual(offsets)
    expect(withEarlyArrivals(offsets.slice(0, 4), 1, 1000)).toEqual([-875, -625, -375, -125])
    expect(withEarlyArrivals(offsets, 0.3, 1000).filter((offset) => offset < 0)).toHaveLength(3)
  })

  it('never puts an early buyer at or before the moment the room opens, where the API still refuses the room', () => {
    const arrivals = burstArrivals(10_000, seededRandom(1))
    const early = withEarlyArrivals(arrivals, 0.5, 60_000).filter((offset, index) => offset !== arrivals[index])

    expect(early).toHaveLength(5500)
    expect(Math.min(...early)).toBeGreaterThan(-60_000)
  })

  it('sends a constant rate at even spacing', () => {
    expect(constantArrivals(4, 1000)).toEqual([0, 250, 500, 750])
  })
})
