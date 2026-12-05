import { describe, expect, it } from 'vitest'
import { brokenRules, distroNoise, noiseDuring, powerNoise, pressureNoise, processNoise, quietDuring, turboNoise, withoutOwnLoad } from '../src/quiet.ts'
import { sampleSeconds, shortestJudgedMs } from '../src/watch.ts'
import { aQuietRun } from './builders.ts'

describe('the quiet rules during a run', () => {
  it("take a step's own known load off Windows outside the VM before judging it, never below zero, so a pinned host process isn't its own noise", () => {
    const withOpenssl = aQuietRun({ outsideVmMeanPercent: 15, outsideVmMaxPercent: 20 })

    expect(brokenRules(withOpenssl)).toEqual(['windowsMean'])
    expect(withoutOwnLoad(withOpenssl, 6.25)).toMatchObject({ outsideVmMeanPercent: 8.75, outsideVmMaxPercent: 13.75 })
    expect(brokenRules(withoutOwnLoad(withOpenssl, 6.25))).toEqual([])
    expect(withoutOwnLoad(aQuietRun({ outsideVmMeanPercent: 3 }), 6.25).outsideVmMeanPercent).toBe(0)
  })

  it("refuse a window in which a cgroup outside the lab went away, since its sum can't be read across that", () => {
    const windows = [{ at: 10, processorPerformance: 100, outsideVmPercent: 1 }]
    const vm = [{ at: 10, othersCores: -40, othersIoMBps: 0, cpuSome: 0, ioSome: 0, labCores: {} }]

    expect(() => quietDuring(windows, vm, { startedAt: 0, endedAt: 20 }, 5)).toThrow()
  })

  it('summarize only the samples whose whole interval lies inside a window', () => {
    const windows = [10, 20, 30].map((at) => ({ at, processorPerformance: at * 3, outsideVmPercent: at / 10 }))
    const vm = [10, 20, 30].map((at) => ({ at, othersCores: at / 100, othersIoMBps: 0, cpuSome: 0, ioSome: at, labCores: {} }))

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

  it('refuse a window that either sampler recorded nothing in, instead of reporting it as quiet', () => {
    const windows = [{ at: 10, processorPerformance: 100, outsideVmPercent: 1 }]
    const vm = [{ at: 10, othersCores: 0.1, othersIoMBps: 0, cpuSome: 0, ioSome: 0, labCores: {} }]

    expect(() => quietDuring(windows, [], { startedAt: 0, endedAt: 20 }, 5)).toThrow()
    expect(() => quietDuring([], vm, { startedAt: 0, endedAt: 20 }, 5)).toThrow()
  })

  it('let a run through when everything stayed under the idle readings', () => {
    expect(noiseDuring(aQuietRun(), { clock: 140, from: 'the first clean run' })).toEqual([])
  })

  it.each([
    [{ outsideVmMeanPercent: 12 }, 'Windows outside the VM averaged 12.0% of the machine'],
    [{ outsideVmMaxPercent: 30 }, 'Windows outside the VM reached 30.0% of the machine'],
    [{ othersCoresMean: 1 }, 'the VM outside the lab averaged 1.00 cores'],
    [{ othersCoresMax: 3 }, 'the VM outside the lab reached 3.00 cores'],
    [{ othersIoMBpsMax: 3 }, 'the VM outside the lab reached 3.0 MB/s of IO'],
  ])('mark a run contaminated when %o', (breach, reason) => {
    expect(noiseDuring(aQuietRun(breach), { clock: 136, from: 'the first clean run' })).toEqual([reason])
  })

  it('name the rule each breach broke, so a planted load can be matched to the rule it has to break', () => {
    expect(brokenRules(aQuietRun({ othersCoresMean: 2 }))).toEqual(['othersMean'])
    expect(brokenRules(aQuietRun({ outsideVmMeanPercent: 20, othersIoMBpsMax: 50 }))).toEqual(['windowsMean', 'othersIo'])
  })

  it("won't judge a Windows mean over fewer samples than any committed run was judged on", () => {
    expect(noiseDuring(aQuietRun({ windowsSamples: 3 }))).toEqual(["the window held 3 of Windows' samples, under the 4 a mean needs"])
    expect(noiseDuring(aQuietRun({ windowsSamples: 4 }))).toEqual([])
  })

  it('hold a short step open long enough to see that many complete intervals, wherever the sampler is in its cycle', () => {
    const intervalMs = sampleSeconds * 1000
    for (let phaseMs = 0; phaseMs < intervalMs; phaseMs += 125) {
      const windows = Array.from({ length: 20 }, (_, index) => ({ at: phaseMs + index * intervalMs, processorPerformance: 100, outsideVmPercent: 1 }))
      const vm = windows.map(({ at }) => ({ at, othersCores: 0.1, othersIoMBps: 0, cpuSome: 0, ioSome: 0, labCores: {} }))
      const startedAt = 2 * intervalMs

      expect(quietDuring(windows, vm, { startedAt, endedAt: startedAt + shortestJudgedMs }, intervalMs).windowsSamples).toBeGreaterThanOrEqual(4)
    }
  })

  it('leave the clock out when there is no clean run to compare it with yet', () => {
    expect(noiseDuring(aQuietRun({ processorPerformanceMean: 90 }))).toEqual([])
  })

  it('mark a run contaminated when its clock moved more than 10% from the clock it is compared with, and say which run that was', () => {
    const reference = { clock: 136, from: 'the same cell in session 1' }
    expect(noiseDuring(aQuietRun({ processorPerformanceMean: 120 }), reference)).toEqual([
      'the clock averaged 120% of base against 136% in the same cell in session 1',
    ])
    expect(noiseDuring(aQuietRun({ processorPerformanceMean: 125 }), reference)).toEqual([])
  })

  it('let the clock move exactly 10% either way, and no more', () => {
    const reference = { clock: 150, from: 'the same cell in session 1' }
    expect(noiseDuring(aQuietRun({ processorPerformanceMean: 165 }), reference)).toEqual([])
    expect(noiseDuring(aQuietRun({ processorPerformanceMean: 135 }), reference)).toEqual([])
    expect(noiseDuring(aQuietRun({ processorPerformanceMean: 165.1 }), reference)).toHaveLength(1)
    expect(noiseDuring(aQuietRun({ processorPerformanceMean: 134.9 }), reference)).toHaveLength(1)
  })
})

describe('the quiet rules before a session and after each run', () => {
  it('want the laptop plugged in and in best performance', () => {
    expect(powerNoise({ pluggedIn: true, powerMode: 'best performance' })).toEqual([])
    expect(powerNoise({ pluggedIn: false, powerMode: 'balanced' })).toEqual(['the laptop is on battery', 'the power mode is balanced'])
  })

  it('want turbo on, with both processor limits at 100%', () => {
    expect(turboNoise({ maxProcessorState: 100, maxProcessorStateClass1: 100 })).toEqual([])
    expect(turboNoise({ maxProcessorState: 100, maxProcessorStateClass1: 99 })).toEqual([
      'the maximum processor state is 100% and 99% for class 1, so turbo is limited',
    ])
  })

  it("let Docker's VM, Docker Desktop and the terminal through, and no other process above 1% of the machine", () => {
    const busy = ['vmmemWSL', 'com.docker.backend', 'Docker Desktop', 'WindowsTerminal', 'OpenConsole', 'MsMpEng'].map((name, pid) => ({
      name,
      pid,
      percentOfMachine: 3,
    }))

    expect(processNoise([...busy, { name: 'chrome', pid: 9, percentOfMachine: 1 }])).toEqual(['MsMpEng uses 3% of the machine'])
  })

  it("let Docker Desktop's own WSL distros through, and no other, since another distro runs in the same VM outside Docker's cgroups", () => {
    expect(distroNoise(['docker-desktop', 'docker-desktop-data', 'docker-desktop-dev', 'Ubuntu'])).toEqual([
      'WSL distro docker-desktop-dev is running',
      'WSL distro Ubuntu is running',
    ])
  })

  it("want the VM's cpu and io pressure under 5%", () => {
    expect(pressureNoise({ cpuSome: 4.9, ioSome: 0 })).toEqual([])
    expect(pressureNoise({ cpuSome: 5, ioSome: 12.5 })).toEqual(['cpu some avg10 is 5%', 'io some avg10 is 12.5%'])
  })
})
