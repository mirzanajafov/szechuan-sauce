import { runningWslDistros, windowsEnvironment, windowsProcesses } from './environment.ts'
import { laptop } from './host.ts'
import { writeRaw } from './output.ts'
import { distroNoise, noiseDuring, powerNoise, pressureNoise, processNoise, quietDuring, turboNoise } from './quiet.ts'
import { startVmSampler, startWindowsSampler, vmSamples } from './samplers.ts'
import { allSucceeded } from './settle.ts'
import { foreignContainers, labVmSampler } from './system.ts'
import type { Timed } from './timed.ts'

export const sampleSeconds = 5
export const settleMs = 30_000

export async function setupNoise(): Promise<string[]> {
  const [environment, foreign, distros] = await Promise.all([windowsEnvironment(), foreignContainers(laptop), runningWslDistros()])
  return [...powerNoise(environment), ...turboNoise(environment), ...foreign.map((container) => `container ${container} is running`), ...distroNoise(distros)]
}

export function refuseNoise(what: string, noise: readonly string[], rehearsal: boolean): void {
  if (noise.length > 0 && !rehearsal) throw new Error(`${what}: ${noise.join('; ')}`)
}

export async function refuseUnlessSetUp(experiment: string, what: string, rehearsal: boolean): Promise<void> {
  const noise = await setupNoise()
  if (noise.length > 0 && !rehearsal) writeRaw(experiment, `refused-${String(Date.now())}`, { refused: what, noise })
  refuseNoise(what, noise, rehearsal)
}

export type QuietWatch = ReturnType<typeof watchQuiet>

export function watchQuiet() {
  const windows = startWindowsSampler(sampleSeconds)
  const vm = startVmSampler(labVmSampler, sampleSeconds)
  const quietIn = (window: Timed) => {
    windows.checkSince(window.startedAt)
    vm.checkSince(window.startedAt)
    return quietDuring(windows.samples, vmSamples(vm.samples), window, sampleSeconds * 1000)
  }
  return {
    quietIn,
    judge: async (window: Timed, clock?: number) => {
      const stats = quietIn(window)
      const setup = await setupNoise()
      return { stats, setup, noise: [...noiseDuring(stats, clock), ...setup] }
    },
    noiseBefore: async () => {
      const pressure = vmSamples(vm.samples).at(-1)
      if (!pressure) throw new Error('the VM sampler had no reading by the time the lab settled')
      return [...(await setupNoise()), ...processNoise(await windowsProcesses()), ...pressureNoise(pressure)]
    },
    readings: () => ({ windows: windows.samples, vm: vm.samples }),
    stop: () => allSucceeded([windows.stop(), vm.stop()]),
  }
}
