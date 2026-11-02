import { describe, expect, it } from 'vitest'
import { longestGap, parseServerSnapshot, parseTypeperf, parseVmReading, slotSampleGap, vmSamples } from '../src/samplers.ts'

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

describe('watching a sampler', () => {
  it('finds the longest stretch without a reading, counting from the start of the window to now', () => {
    expect(longestGap([105, 110, 115], 100, 120)).toBe(5)
    expect(longestGap([105, 110], 100, 140)).toBe(30)
    expect(longestGap([90], 100, 140)).toBe(40)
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
  const sampleAt = (at: number) => ({ at, free: new Set<number>(), pending: new Map<number, number>() })

  it('passes samples a tenth of a second apart from the start of the drop to its settling', () => {
    expect(slotSampleGap([0, 100, 200, 300].map(sampleAt), 50, 300)).toBeUndefined()
  })

  it('passes one missed sample, a gap of two intervals', () => {
    expect(slotSampleGap([0, 100, 300, 400].map(sampleAt), 0, 400)).toBeUndefined()
  })

  it('fails a sampler that started late, stalled, or stopped before the drop settled', () => {
    expect(slotSampleGap([250, 350].map(sampleAt), 0, 350)).toBe('the slot sampler went 250 ms without a sample')
    expect(slotSampleGap([0, 100, 350].map(sampleAt), 0, 350)).toBe('the slot sampler went 250 ms without a sample')
    expect(slotSampleGap([0, 100].map(sampleAt), 0, 2000)).toBe('the slot sampler went 1900 ms without a sample')
    expect(slotSampleGap([], 0, 2000)).toBe('the slot sampler went 2000 ms without a sample')
  })
})
