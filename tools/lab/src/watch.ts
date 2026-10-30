import { runningWslDistros, windowsEnvironment, windowsProcesses } from './environment.ts'
import type { Host } from './host.ts'
import { distroNoise, powerNoise, pressureNoise, processNoise, quietDuring, turboNoise } from './quiet.ts'
import { startVmSampler, startWindowsSampler, vmSamples } from './samplers.ts'
import { allSucceeded } from './settle.ts'
import { foreignContainers, labVmSampler } from './system.ts'
import type { Timed } from './timed.ts'

export const sampleSeconds = 5
export const settleMs = 30_000

export async function setupNoise(host: Host): Promise<string[]> {
  const [environment, foreign, distros] = await Promise.all([windowsEnvironment(), foreignContainers(host), runningWslDistros()])
  return [...powerNoise(environment), ...turboNoise(environment), ...foreign.map((container) => `container ${container} is running`), ...distroNoise(distros)]
}

export function refuseNoise(what: string, noise: readonly string[], rehearsal: boolean): void {
  if (noise.length > 0 && !rehearsal) throw new Error(`${what}: ${noise.join('; ')}`)
}

export type QuietWatch = ReturnType<typeof watchQuiet>

export function watchQuiet() {
  const windows = startWindowsSampler(sampleSeconds)
  const vm = startVmSampler(labVmSampler, sampleSeconds)
  return {
    quietIn: (window: Timed) => {
      windows.checkSince(window.startedAt)
      vm.checkSince(window.startedAt)
      return quietDuring(windows.samples, vmSamples(vm.samples), window, sampleSeconds * 1000)
    },
    noiseBefore: async (host: Host) => {
      const pressure = vmSamples(vm.samples).at(-1)
      if (!pressure) throw new Error('the VM sampler had no reading by the time the lab settled')
      return [...(await setupNoise(host)), ...processNoise(await windowsProcesses()), ...pressureNoise(pressure)]
    },
    readings: () => ({ windows: windows.samples, vm: vm.samples }),
    stop: () => allSucceeded([windows.stop(), vm.stop()]),
  }
}
