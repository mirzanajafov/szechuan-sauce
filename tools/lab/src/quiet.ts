import type { BusyProcess, WindowsEnvironment } from './environment.ts'
import type { VmSample, WindowsSample } from './samplers.ts'
import { mean } from './statistics.ts'
import type { Timed } from './timed.ts'

export const quietLimits = {
  leastWindowsSamples: 4,
  windowsMeanPercent: 12,
  windowsMaxPercent: 30,
  othersMeanCores: 1,
  othersMaxCores: 3,
  othersIoMaxMBps: 3,
  clockDrift: 0.1,
  pressurePercent: 5,
  busyProcessPercent: 1,
}

const expectedProcesses = /^(vmmem|com\.docker|docker desktop|windowsterminal|openconsole)/i

export type QuietStats = ReturnType<typeof quietDuring>

export function samplesInside<T extends { at: number }>(samples: readonly T[], { startedAt, endedAt }: Timed, intervalMs: number): [T, ...T[]] {
  const [first, ...rest] = samples.filter((sample) => sample.at - intervalMs >= startedAt && sample.at <= endedAt)
  if (!first) throw new Error(`a sampler recorded nothing from ${new Date(startedAt).toISOString()} to ${new Date(endedAt).toISOString()}`)
  return [first, ...rest]
}

export function quietDuring(windows: readonly WindowsSample[], vm: readonly VmSample[], window: Timed, intervalMs: number) {
  const { startedAt, endedAt } = window
  const windowsInside = samplesInside(windows, window, intervalMs)
  const vmInside = samplesInside(vm, window, intervalMs)
  if (vmInside.some((sample) => sample.othersCores < 0 || sample.othersIoMBps < 0))
    throw new Error(
      `a cgroup outside the lab went away between ${new Date(startedAt).toISOString()} and ${new Date(endedAt).toISOString()}, so its load can't be read`,
    )
  return {
    windowsSamples: windowsInside.length,
    vmSamples: vmInside.length,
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

export function withoutOwnLoad(stats: QuietStats, ownPercent: number): QuietStats {
  return {
    ...stats,
    outsideVmMeanPercent: Math.max(0, stats.outsideVmMeanPercent - ownPercent),
    outsideVmMaxPercent: Math.max(0, stats.outsideVmMaxPercent - ownPercent),
  }
}

export type QuietRule = 'windowsMean' | 'windowsMax' | 'othersMean' | 'othersMax' | 'othersIo'

export interface ClockReference {
  clock: number
  from: string
}

export function brokenRules(stats: QuietStats): QuietRule[] {
  const rules: [QuietRule, boolean][] = [
    ['windowsMean', stats.outsideVmMeanPercent >= quietLimits.windowsMeanPercent],
    ['windowsMax', stats.outsideVmMaxPercent >= quietLimits.windowsMaxPercent],
    ['othersMean', stats.othersCoresMean >= quietLimits.othersMeanCores],
    ['othersMax', stats.othersCoresMax >= quietLimits.othersMaxCores],
    ['othersIo', stats.othersIoMBpsMax >= quietLimits.othersIoMaxMBps],
  ]
  return rules.flatMap(([rule, broken]) => (broken ? [rule] : []))
}

export function noiseDuring(stats: QuietStats, against: ClockReference | null = null): string[] {
  const reasons: Record<QuietRule, string> = {
    windowsMean: `Windows outside the VM averaged ${stats.outsideVmMeanPercent.toFixed(1)}% of the machine`,
    windowsMax: `Windows outside the VM reached ${stats.outsideVmMaxPercent.toFixed(1)}% of the machine`,
    othersMean: `the VM outside the lab averaged ${stats.othersCoresMean.toFixed(2)} cores`,
    othersMax: `the VM outside the lab reached ${stats.othersCoresMax.toFixed(2)} cores`,
    othersIo: `the VM outside the lab reached ${stats.othersIoMBpsMax.toFixed(1)} MB/s of IO`,
  }
  const clockMoved = against !== null && Math.abs(stats.processorPerformanceMean - against.clock) > quietLimits.clockDrift * against.clock
  const fewSamples = stats.windowsSamples < quietLimits.leastWindowsSamples
  return [
    ...(fewSamples
      ? [`the window held ${String(stats.windowsSamples)} of Windows' samples, under the ${String(quietLimits.leastWindowsSamples)} a mean needs`]
      : []),
    ...brokenRules(stats).map((rule) => reasons[rule]),
    ...(clockMoved ? [`the clock averaged ${stats.processorPerformanceMean.toFixed(0)}% of base against ${against.clock.toFixed(0)}% in ${against.from}`] : []),
  ]
}

export function powerNoise({ pluggedIn, powerMode }: Pick<WindowsEnvironment, 'pluggedIn' | 'powerMode'>): string[] {
  return [...(pluggedIn ? [] : ['the laptop is on battery']), ...(powerMode === 'best performance' ? [] : [`the power mode is ${powerMode}`])]
}

export function turboNoise({
  maxProcessorState,
  maxProcessorStateClass1,
}: Pick<WindowsEnvironment, 'maxProcessorState' | 'maxProcessorStateClass1'>): string[] {
  return maxProcessorState === 100 && maxProcessorStateClass1 === 100
    ? []
    : [`the maximum processor state is ${String(maxProcessorState)}% and ${String(maxProcessorStateClass1)}% for class 1, so turbo is limited`]
}

export function busyProcesses(processes: readonly BusyProcess[]): BusyProcess[] {
  return processes.filter((process) => process.percentOfMachine > quietLimits.busyProcessPercent)
}

export function noisyProcesses(processes: readonly BusyProcess[]): BusyProcess[] {
  return busyProcesses(processes).filter((process) => !expectedProcesses.test(process.name))
}

export function processNoise(processes: readonly BusyProcess[]): string[] {
  return noisyProcesses(processes).map((process) => `${process.name} uses ${String(process.percentOfMachine)}% of the machine`)
}

const dockerDistros = ['docker-desktop', 'docker-desktop-data']

export function distroNoise(distros: readonly string[]): string[] {
  return distros.filter((distro) => !dockerDistros.includes(distro)).map((distro) => `WSL distro ${distro} is running`)
}

export function pressureNoise({ cpuSome, ioSome }: Pick<VmSample, 'cpuSome' | 'ioSome'>): string[] {
  return [
    ...(cpuSome < quietLimits.pressurePercent ? [] : [`cpu some avg10 is ${String(cpuSome)}%`]),
    ...(ioSome < quietLimits.pressurePercent ? [] : [`io some avg10 is ${String(ioSome)}%`]),
  ]
}
