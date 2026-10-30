import { windowsEnvironment, windowsProcesses } from './environment.ts'
import type { Host } from './host.ts'
import { powerNoise, pressureNoise, processNoise, quietDuring, type QuietStats, turboNoise } from './quiet.ts'
import { startVmSampler, startWindowsSampler, type VmReading, vmSamples, type WindowsSample } from './samplers.ts'
import { allSucceeded } from './settle.ts'
import { foreignContainers, labVmSampler } from './system.ts'
import type { Timed } from './timed.ts'

export const sampleSeconds = 5
export const settleMs = 30_000

export interface QuietWatch {
  quietIn(window: Timed): QuietStats
  noiseBefore(host: Host): Promise<string[]>
  readings(): { windows: readonly WindowsSample[]; vm: readonly VmReading[] }
  stop(): Promise<void>
}

export async function setupNoise(host: Host): Promise<string[]> {
  const [environment, foreign] = await Promise.all([windowsEnvironment(), foreignContainers(host)])
  return [...powerNoise(environment), ...turboNoise(environment), ...foreign.map((container) => `container ${container} is running`)]
}

export function refuseNoise(what: string, noise: readonly string[], rehearsal: boolean): void {
  if (noise.length > 0 && !rehearsal) throw new Error(`${what}: ${noise.join('; ')}`)
}

export function watchQuiet(): QuietWatch {
  const windows = startWindowsSampler(sampleSeconds)
  const vm = startVmSampler(labVmSampler, sampleSeconds)
  return {
    quietIn: (window) => {
      windows.checkSince(window.startedAt)
      vm.checkSince(window.startedAt)
      return quietDuring(windows.samples, vmSamples(vm.samples), window, sampleSeconds * 1000)
    },
    noiseBefore: async (host) => {
      const pressure = vmSamples(vm.samples).at(-1)
      if (!pressure) throw new Error('the VM sampler had no reading by the time the lab settled')
      return [...(await setupNoise(host)), ...processNoise(await windowsProcesses()), ...pressureNoise(pressure)]
    },
    readings: () => ({ windows: windows.samples, vm: vm.samples }),
    stop: () => allSucceeded([windows.stop(), vm.stop()]),
  }
}
