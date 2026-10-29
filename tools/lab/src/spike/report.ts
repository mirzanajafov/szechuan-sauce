import type { VmSample, WindowsSample } from '../samplers.ts'
import type { GeneratorStep, Timed } from './measures.ts'

export const spreadLimit = 0.1
export const lagLimitMs = 20

export interface Quiet {
  samples: number
  processorPerformanceMean: number
  processorPerformanceMin: number
  outsideVmMeanPercent: number
  outsideVmMaxPercent: number
  othersCoresMean: number
  othersCoresMax: number
  othersIoMBpsMax: number
  cpuSomeMax: number
  ioSomeMax: number
}

export interface Capacity {
  vcpus: number
  rate: number
  passed: number
  of: number
  scheduleLagP99Ms: number
  dispatchP50Ms: number
}

export function mean(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0) / values.length
}

export function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = sorted.length / 2
  return Number.isInteger(middle) ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2 : (sorted[Math.floor(middle)] ?? 0)
}

export function spread(values: readonly number[]): number {
  return (Math.max(...values) - Math.min(...values)) / median(values)
}

export function firstToLast(values: readonly number[], edge = 3): number | null {
  if (values.length < 2 * edge) return null
  return mean(values.slice(-edge)) / mean(values.slice(0, edge)) - 1
}

export function quietDuring(windows: readonly WindowsSample[], vm: readonly VmSample[], { startedAt, endedAt }: Timed): Quiet {
  const inside = <T extends { at: number }>(samples: readonly T[]) => samples.filter((sample) => sample.at >= startedAt && sample.at <= endedAt)
  const windowsInside = inside(windows)
  const vmInside = inside(vm)
  if (windowsInside.length === 0 || vmInside.length === 0)
    throw new Error(`a sampler recorded nothing from ${new Date(startedAt).toISOString()} to ${new Date(endedAt).toISOString()}`)
  return {
    samples: Math.max(windowsInside.length, vmInside.length),
    processorPerformanceMean: mean(windowsInside.map((sample) => sample.processorPerformance)),
    processorPerformanceMin: Math.min(...windowsInside.map((sample) => sample.processorPerformance)),
    outsideVmMeanPercent: mean(windowsInside.map((sample) => sample.outsideVmPercent)),
    outsideVmMaxPercent: Math.max(...windowsInside.map((sample) => sample.outsideVmPercent)),
    othersCoresMean: mean(vmInside.map((sample) => sample.othersCores)),
    othersCoresMax: Math.max(...vmInside.map((sample) => sample.othersCores)),
    othersIoMBpsMax: Math.max(...vmInside.map((sample) => sample.othersIoMBps)),
    cpuSomeMax: Math.max(...vmInside.map((sample) => sample.cpuSome)),
    ioSomeMax: Math.max(...vmInside.map((sample) => sample.ioSome)),
  }
}

export function generatorCapacity(repetitions: readonly (readonly GeneratorStep[])[]): Capacity[] {
  return (repetitions[0] ?? []).map((step, position) => {
    const across = repetitions.flatMap((steps) => steps[position] ?? [])
    return {
      vcpus: step.vcpus,
      rate: step.rate,
      passed: across.filter((each) => each.scheduleLagP99Ms < lagLimitMs && each.failures === 0).length,
      of: across.length,
      scheduleLagP99Ms: median(across.map((each) => each.scheduleLagP99Ms)),
      dispatchP50Ms: median(across.map((each) => each.dispatchP50Ms)),
    }
  })
}

export function sustained(capacity: readonly Capacity[]): { vcpus: number; rate: number | null }[] {
  const vcpus = [...new Set(capacity.map((step) => step.vcpus))]
  return vcpus.map((count) => {
    const steps = capacity.filter((step) => step.vcpus === count).sort((a, b) => a.rate - b.rate)
    const firstFailed = steps.findIndex((step) => step.passed < step.of)
    const held = firstFailed === -1 ? steps : steps.slice(0, firstFailed)
    return { vcpus: count, rate: held.at(-1)?.rate ?? null }
  })
}

export function decide(throughputSpread: number, openLoopP50Spread: number, turboOff: boolean): 'laptop' | 'turbo_off' | 'stop_and_report' {
  if (throughputSpread < spreadLimit && openLoopP50Spread < spreadLimit) return 'laptop'
  return turboOff ? 'stop_and_report' : 'turbo_off'
}
