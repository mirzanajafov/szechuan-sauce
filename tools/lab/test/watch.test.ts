import { describe, expect, it } from 'vitest'
import { quietWaitMs, untilQuiet } from '../src/watch.ts'

const sampleMs = 10_000

function aLaptop(readings: string[][]) {
  let clock = 0
  let read = 0
  return {
    read: () => {
      clock += sampleMs
      const reading = readings[Math.min(read, readings.length - 1)] ?? []
      read += 1
      return Promise.resolve(reading)
    },
    timing: {
      now: () => clock,
      pause: (ms: number) => {
        clock += ms
        return Promise.resolve()
      },
    },
    reads: () => read,
  }
}

describe('the check before the first step', () => {
  it('goes on after one reading when the laptop is quiet, with nothing busy to record', async () => {
    const laptop = aLaptop([[]])

    expect(await untilQuiet(laptop.read, false, laptop.timing)).toEqual({ noise: [], waitedMs: sampleMs, busyWhileWaiting: [] })
  })

  it('waits while something is busy after the builds, and records how long and what was busy', async () => {
    const laptop = aLaptop([['msmpeng uses 1.3% of the machine'], ['msmpeng uses 1.1% of the machine'], []])
    const before = await untilQuiet(laptop.read, false, laptop.timing)

    expect(before.noise).toEqual([])
    expect(before.busyWhileWaiting).toEqual([
      { at: sampleMs, noise: ['msmpeng uses 1.3% of the machine'] },
      { at: 2 * sampleMs + 5000, noise: ['msmpeng uses 1.1% of the machine'] },
    ])
    expect(before.waitedMs).toBe(3 * sampleMs + 2 * 5000)
  })

  it('stops waiting after 3 minutes and hands back the noise still there, for the caller to refuse', async () => {
    const laptop = aLaptop([['msmpeng uses 1.3% of the machine']])
    const before = await untilQuiet(laptop.read, false, laptop.timing)

    expect(before.noise).toEqual(['msmpeng uses 1.3% of the machine'])
    expect(before.waitedMs).toBeGreaterThanOrEqual(quietWaitMs)
    expect(before.waitedMs).toBeLessThan(quietWaitMs + sampleMs + 5000)
  })

  it("doesn't wait in a rehearsal, which never refuses for noise", async () => {
    const laptop = aLaptop([['msmpeng uses 1.3% of the machine'], []])

    expect((await untilQuiet(laptop.read, true, laptop.timing)).noise).toEqual(['msmpeng uses 1.3% of the machine'])
    expect(laptop.reads()).toBe(1)
  })
})
