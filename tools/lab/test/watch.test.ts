import { describe, expect, it } from 'vitest'
import { quietWaitMs, untilQuiet } from '../src/watch.ts'

const sampleMs = 10_000
const pollMs = 5000

function aLaptop(busy: string[][], setup: string[] = []) {
  let clock = 0
  let reads = 0
  return {
    read: {
      setup: () => Promise.resolve(setup),
      busy: () => {
        clock += sampleMs
        const reading = busy[Math.min(reads, busy.length - 1)] ?? []
        reads += 1
        return Promise.resolve(reading)
      },
    },
    timing: {
      pollMs,
      now: () => clock,
      pause: (ms: number) => {
        clock += ms
        return Promise.resolve()
      },
    },
    reads: () => reads,
  }
}

describe('the check before the first step', () => {
  it('goes on after one reading when the laptop is quiet, with no wait to record', async () => {
    const laptop = aLaptop([[]])

    expect(await untilQuiet(laptop.read, laptop.timing)).toEqual({ noise: [], waitedMs: 0, busyWhileWaiting: [] })
  })

  it('waits while something is busy after the builds, and records how long after the first reading each busy one came', async () => {
    const laptop = aLaptop([['msmpeng uses 1.3% of the machine'], ['msmpeng uses 1.1% of the machine'], []])

    expect(await untilQuiet(laptop.read, laptop.timing)).toEqual({
      noise: [],
      waitedMs: 2 * (pollMs + sampleMs),
      busyWhileWaiting: [
        { afterMs: 0, noise: ['msmpeng uses 1.3% of the machine'] },
        { afterMs: pollMs + sampleMs, noise: ['msmpeng uses 1.1% of the machine'] },
      ],
    })
  })

  it('stops before a poll would take the wait past 3 minutes, and hands back the noise still there for the caller to refuse', async () => {
    const laptop = aLaptop([['msmpeng uses 1.3% of the machine']])
    const before = await untilQuiet(laptop.read, laptop.timing)

    expect(before.noise).toEqual(['msmpeng uses 1.3% of the machine'])
    expect(before.waitedMs).toBe(quietWaitMs)
    expect(laptop.reads()).toBe(1 + quietWaitMs / (pollMs + sampleMs))
  })

  it('never waits past its limit when the polls do not divide it', async () => {
    const laptop = aLaptop([['msmpeng uses 1.3% of the machine']])

    expect((await untilQuiet(laptop.read, { ...laptop.timing, waitMs: 40_000 })).waitedMs).toBe(2 * (pollMs + sampleMs))
  })

  it("hands setup noise back after the first reading without waiting, since waiting can't fix the setup", async () => {
    const laptop = aLaptop([['msmpeng uses 1.3% of the machine'], []], ['container avs-ui is running'])

    expect(await untilQuiet(laptop.read, laptop.timing)).toEqual({
      noise: ['container avs-ui is running', 'msmpeng uses 1.3% of the machine'],
      waitedMs: 0,
      busyWhileWaiting: [],
    })
    expect(laptop.reads()).toBe(1)
  })

  it("doesn't wait when the limit is 0, as in a rehearsal", async () => {
    const laptop = aLaptop([['msmpeng uses 1.3% of the machine'], []])

    expect((await untilQuiet(laptop.read, { ...laptop.timing, waitMs: 0 })).noise).toEqual(['msmpeng uses 1.3% of the machine'])
    expect(laptop.reads()).toBe(1)
  })
})
