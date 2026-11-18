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

  it('moves exactly the share of buyers, picked evenly through the order, to a constant rate over the open window, and leaves the rest as they were', () => {
    const offsets = [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100]

    expect(withEarlyArrivals(offsets, 0.5, 1000)).toEqual([0, -1000, 20, -800, 40, -600, 60, -400, 80, -200, 100])
    expect(withEarlyArrivals(offsets, 0, 1000)).toEqual(offsets)
    expect(withEarlyArrivals(offsets.slice(0, 4), 1, 1000)).toEqual([-1000, -750, -500, -250])
    expect(withEarlyArrivals(offsets, 0.3, 1000).filter((offset) => offset < 0)).toHaveLength(3)
  })

  it('sends a constant rate at even spacing', () => {
    expect(constantArrivals(4, 1000)).toEqual([0, 250, 500, 750])
  })
})
