import { describe, expect, it } from 'vitest'
import {
  clockRecord,
  clockSteps,
  parseClockReading,
  parseServerSnapshot,
  parseSlotSampleLine,
  parseTypeperf,
  parseVmReading,
  vmSamples,
} from '../src/samplers.ts'

const aClockReading = (at: number, offsetNs: number, readNs = 200) => ({ at, offsetNs, readNs })

const aReading = (at: number, uptimeSeconds: number, othersUsec: number, othersIoBytes = 0) => ({
  at,
  uptimeSeconds,
  othersUsec,
  othersIoBytes,
  cpuSome: 0.5,
  ioSome: 1.5,
})

describe('the Windows sampler', () => {
  it('takes the clock and the share of the machine used outside the VM from a typeperf line', () => {
    const line = '"10/29/2026 18:05:04.667","92.5","25.0","200.0"'

    expect(parseTypeperf(line, 1000, 16)).toEqual({ at: 1000, processorPerformance: 92.5, outsideVmPercent: 12.5 })
  })

  it('skips the header and lines with a value missing or one typeperf could not read', () => {
    expect(parseTypeperf('"(PDH-CSV 4.0)","\\\\HOST\\Processor Information(_Total)\\% Processor Performance","a","b"', 0, 16)).toBeUndefined()
    expect(parseTypeperf('"10/29/2026 18:05:04.667"," ","25.0","200.0"', 0, 16)).toBeUndefined()
    expect(parseTypeperf('"10/29/2026 18:05:04.667","-1","25.0","200.0"', 0, 16)).toBeUndefined()
  })

  it('refuses a value written with a decimal comma instead of reading only its whole part', () => {
    expect(parseTypeperf('"29.10.2026 18:05:04.667","92,5","25,0","200,0"', 0, 16)).toBeUndefined()
  })
})

describe('the sampler of the cgroups outside the lab', () => {
  it('reads one line of the VM script', () => {
    expect(parseVmReading('12.34 400 2000 0.50 1.50 ', 7)).toEqual(aReading(7, 12.34, 400, 2000))
    expect(parseVmReading('12.34 400 2000', 7)).toBeUndefined()
  })

  it("counts as others what the cgroups other than the lab's used between two readings", () => {
    const readings = [aReading(0, 100, 6_000_000, 0), aReading(5000, 105, 6_500_000, 5_000_000)]

    expect(vmSamples(readings)).toEqual([{ at: 5000, othersCores: 0.1, othersIoMBps: 1, cpuSome: 0.5, ioSome: 1.5 }])
  })

  it("times each interval by the VM's own clock, so readings that reach the host together still give their real rate", () => {
    const readings = [aReading(5000, 100, 6_000_000), aReading(5000, 105, 6_500_000)]

    expect(vmSamples(readings)[0]?.othersCores).toBeCloseTo(0.1)
  })
})

describe('the server snapshot', () => {
  it('adds up the CPU of every container that is not the lab, skips one that is stopping, and keeps the load and pressure', () => {
    const output = [
      '8.84 8.50 8.91 10/453 20',
      '61.20',
      '3.10',
      'portalgun-web-1 70.5%',
      'matchium-api-1 30.0%',
      'poof-web --',
      'szechuan-lab-postgres 95.0%',
      '',
    ].join('\n')

    expect(parseServerSnapshot(output, 9, (name) => name.startsWith('szechuan-lab'))).toEqual({
      at: 9,
      loadAverage: 8.84,
      cpuSome: 61.2,
      ioSome: 3.1,
      othersCores: 1.005,
    })
  })
})

describe('the slot sampler', () => {
  it('reads a line of redis-cli --json into a sample and skips any other line, which leaves a gap for the checker to judge', () => {
    expect(parseSlotSampleLine('["1793636097","290500",["1","3"],["2","1793636097100"]]')).toEqual({
      at: 1793636097290,
      free: new Set([1, 3]),
      pending: new Map([[2, 1793636097100]]),
    })
    expect(parseSlotSampleLine('"ERR Error running script"')).toBeUndefined()
    expect(parseSlotSampleLine('["1793636097"')).toBeUndefined()
  })
})

describe('the clock sampler', () => {
  it("reads the VM's wall clock in microseconds, its offset from the monotonic clock and how long the read took", () => {
    expect(parseClockReading('1793920654138424 -242000 180')).toEqual({ at: 1793920654138.424, offsetNs: -242000, readNs: 180 })
    expect(parseClockReading('1793920654138424 -242000')).toBeUndefined()
    expect(parseClockReading('Traceback (most recent call last):')).toBeUndefined()
  })

  it('finds a step of the wall clock against the monotonic clock, back or forward, with its size and the readings it fell between', () => {
    const readings = [aClockReading(0, 0), aClockReading(10, 1000), aClockReading(20, -241_000), aClockReading(30, -240_000), aClockReading(40, 60_000)]

    expect(clockSteps(readings)).toEqual([
      { from: 10, to: 20, byUs: -242 },
      { from: 30, to: 40, byUs: 300 },
    ])
  })

  it("takes a change within half of the two reads' times for the reads' own jitter, and a larger one on a slow read for a step", () => {
    const jitter = [aClockReading(0, 0, 30_000), aClockReading(10, 20_000, 30_000)]
    const stepOnASlowRead = [aClockReading(0, 0), aClockReading(10, 120_000, 60_000)]

    expect(clockSteps(jitter)).toEqual([])
    expect(clockSteps(stepOnASlowRead)).toEqual([{ from: 0, to: 10, byUs: 120 }])
  })

  it("records a run's readings, its longest gap within the run's window, its steps and how the sampler ended", () => {
    expect(clockRecord([aClockReading(5, 0), aClockReading(10, 0), aClockReading(240, -500_000)], { from: 0, to: 300 }, 'stopped')).toEqual({
      readings: 3,
      longestGapMs: 230,
      steps: [{ from: 10, to: 240, byUs: -500 }],
      sampler: 'stopped',
    })
  })

  it('shows a sampler that died at the start as a gap the length of the run', () => {
    expect(clockRecord([aClockReading(3000, 0)], { from: 0, to: 140_000 }, 'failed: the process exited with 1')).toEqual({
      readings: 1,
      longestGapMs: 137_000,
      steps: [],
      sampler: 'failed: the process exited with 1',
    })
  })
})
