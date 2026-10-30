import { busiestWindowsProcesses, windowsEnvironment } from './environment.ts'
import type { Host } from './host.ts'
import type { Timed } from './measures.ts'
import type { VmSample, WindowsSample } from './samplers.ts'
import { mean } from './statistics.ts'
import { foreignContainers } from './system.ts'

export const quietLimits = {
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

export function quietDuring(windows: readonly WindowsSample[], vm: readonly VmSample[], { startedAt, endedAt }: Timed, intervalMs: number) {
  const inside = <T extends { at: number }>(samples: readonly T[]) => samples.filter((sample) => sample.at - intervalMs >= startedAt && sample.at <= endedAt)
  const windowsInside = inside(windows)
  const vmInside = inside(vm)
  if (windowsInside.length === 0 || vmInside.length === 0)
    throw new Error(`a sampler recorded nothing from ${new Date(startedAt).toISOString()} to ${new Date(endedAt).toISOString()}`)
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

export function noiseDuring(stats: QuietStats, sessionClock = stats.processorPerformanceMean): string[] {
  const drift = Math.abs(stats.processorPerformanceMean / sessionClock - 1)
  return [
    ...(stats.outsideVmMeanPercent < quietLimits.windowsMeanPercent
      ? []
      : [`Windows outside the VM averaged ${stats.outsideVmMeanPercent.toFixed(1)}% of the machine`]),
    ...(stats.outsideVmMaxPercent < quietLimits.windowsMaxPercent
      ? []
      : [`Windows outside the VM reached ${stats.outsideVmMaxPercent.toFixed(1)}% of the machine`]),
    ...(stats.othersCoresMean < quietLimits.othersMeanCores ? [] : [`the VM outside the lab averaged ${stats.othersCoresMean.toFixed(2)} cores`]),
    ...(stats.othersCoresMax < quietLimits.othersMaxCores ? [] : [`the VM outside the lab reached ${stats.othersCoresMax.toFixed(2)} cores`]),
    ...(stats.othersIoMBpsMax < quietLimits.othersIoMaxMBps ? [] : [`the VM outside the lab reached ${stats.othersIoMBpsMax.toFixed(1)} MB/s of IO`]),
    ...(drift <= quietLimits.clockDrift
      ? []
      : [`the clock averaged ${stats.processorPerformanceMean.toFixed(0)}% of base against ${sessionClock.toFixed(0)}% in the session's first run`]),
  ]
}

export async function setupNoise(host: Host): Promise<string[]> {
  const { pluggedIn, powerMode } = await windowsEnvironment()
  const foreign = await foreignContainers(host)
  return [
    ...(pluggedIn ? [] : ['the laptop is on battery']),
    ...(powerMode === 'best performance' ? [] : [`the power mode is ${powerMode}`]),
    ...foreign.map((name) => `container ${name} is running`),
  ]
}

export async function noiseBefore(host: Host, pressure: Pick<VmSample, 'cpuSome' | 'ioSome'>): Promise<string[]> {
  const busy = (await busiestWindowsProcesses()).filter(
    (process) => process.percentOfMachine > quietLimits.busyProcessPercent && !expectedProcesses.test(process.name),
  )
  return [
    ...(await setupNoise(host)),
    ...busy.map((process) => `${process.name} uses ${String(process.percentOfMachine)}% of the machine`),
    ...(pressure.cpuSome < quietLimits.pressurePercent ? [] : [`cpu some avg10 is ${String(pressure.cpuSome)}%`]),
    ...(pressure.ioSome < quietLimits.pressurePercent ? [] : [`io some avg10 is ${String(pressure.ioSome)}%`]),
  ]
}
