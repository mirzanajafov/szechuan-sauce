import { describe, expect, it } from 'vitest'
import { noiseDuring, type QuietStats, quietDuring } from '../src/quiet.ts'

function aQuietRun(overrides: Partial<QuietStats> = {}): QuietStats {
  return {
    windowsSamples: 12,
    vmSamples: 12,
    processorPerformanceMean: 136,
    processorPerformanceMin: 120,
    outsideVmMeanPercent: 8,
    outsideVmMaxPercent: 20,
    othersCoresMean: 0.6,
    othersCoresMax: 2,
    othersIoMBpsMax: 1,
    cpuSomeMax: 0,
    ioSomeMax: 0,
    ...overrides,
  }
}

describe('the quiet rules during a run', () => {
  it('summarizes only the samples whose whole interval lies inside a window', () => {
    const windows = [10, 20, 30].map((at) => ({ at, processorPerformance: at * 3, outsideVmPercent: at / 10 }))
    const vm = [10, 20, 30].map((at) => ({ at, othersCores: at / 100, othersIoMBps: 0, cpuSome: 0, ioSome: at }))

    const quiet = quietDuring(windows, vm, { startedAt: 15, endedAt: 30 }, 5)

    expect(quiet).toMatchObject({
      windowsSamples: 2,
      vmSamples: 2,
      processorPerformanceMean: 75,
      processorPerformanceMin: 60,
      outsideVmMaxPercent: 3,
      othersCoresMax: 0.3,
      ioSomeMax: 30,
    })
  })

  it('refuses a window that either sampler recorded nothing in, instead of reporting it as quiet', () => {
    const windows = [{ at: 10, processorPerformance: 100, outsideVmPercent: 1 }]
    const vm = [{ at: 10, othersCores: 0.1, othersIoMBps: 0, cpuSome: 0, ioSome: 0 }]

    expect(() => quietDuring(windows, [], { startedAt: 0, endedAt: 20 }, 5)).toThrow()
    expect(() => quietDuring([], vm, { startedAt: 0, endedAt: 20 }, 5)).toThrow()
  })

  it('let a run through when everything stayed under the idle readings', () => {
    expect(noiseDuring(aQuietRun(), 140)).toEqual([])
  })

  it.each([
    [{ outsideVmMeanPercent: 12 }, 'Windows outside the VM averaged 12.0% of the machine'],
    [{ outsideVmMaxPercent: 30 }, 'Windows outside the VM reached 30.0% of the machine'],
    [{ othersCoresMean: 1 }, 'the VM outside the lab averaged 1.00 cores'],
    [{ othersCoresMax: 3 }, 'the VM outside the lab reached 3.00 cores'],
    [{ othersIoMBpsMax: 3 }, 'the VM outside the lab reached 3.0 MB/s of IO'],
  ])('mark a run contaminated when %o', (breach, reason) => {
    expect(noiseDuring(aQuietRun(breach), 136)).toEqual([reason])
  })

  it('leave the clock out when there is no clean run to compare it with yet', () => {
    expect(noiseDuring(aQuietRun({ processorPerformanceMean: 90 }))).toEqual([])
  })

  it("mark a run contaminated when its clock moved more than 10% from the session's first run", () => {
    expect(noiseDuring(aQuietRun({ processorPerformanceMean: 120 }), 136)).toEqual(["the clock averaged 120% of base against 136% in the session's first run"])
    expect(noiseDuring(aQuietRun({ processorPerformanceMean: 125 }), 136)).toEqual([])
  })
})
