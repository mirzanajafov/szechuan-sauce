import { setTimeout as sleep } from 'node:timers/promises'
import { runningWslDistros, windowsEnvironment, windowsProcesses } from './environment.ts'
import { laptop } from './host.ts'
import { writeRaw } from './output.ts'
import {
  type ClockReference,
  distroNoise,
  noiseDuring,
  powerNoise,
  pressureNoise,
  processNoise,
  quietDuring,
  quietLimits,
  turboNoise,
  withoutOwnLoad,
} from './quiet.ts'
import { startVmSampler, startWindowsSampler, vmSamples } from './samplers.ts'
import { allSucceeded } from './settle.ts'
import { foreignContainers, labVmSampler } from './system.ts'
import { type Timed, timed } from './timed.ts'

export const sampleSeconds = 5
export const shortestJudgedMs = (quietLimits.leastWindowsSamples + 1) * sampleSeconds * 1000

export const quietWaitMs = 3 * 60_000
const quietPollMs = 5000

export interface BusyReading {
  at: number
  noise: string[]
}

export interface QuietBefore {
  noise: string[]
  waitedMs: number
  busyWhileWaiting: BusyReading[]
}

export async function untilQuiet(
  read: () => Promise<string[]>,
  rehearsal: boolean,
  { waitMs = quietWaitMs, pollMs = quietPollMs, now = Date.now, pause = (ms: number) => sleep(ms) } = {},
): Promise<QuietBefore> {
  const startedAt = now()
  const busyWhileWaiting: BusyReading[] = []
  for (;;) {
    const noise = await read()
    const waitedMs = now() - startedAt
    if (noise.length === 0 || rehearsal || waitedMs >= waitMs) return { noise, waitedMs, busyWhileWaiting }
    busyWhileWaiting.push({ at: now(), noise })
    await pause(pollMs)
  }
}

export function heldOpen<T>(measure: () => Promise<T>): Promise<T & Timed> {
  return timed(async () => {
    const heldUntil = Date.now() + shortestJudgedMs
    const measured = await measure()
    await sleep(Math.max(0, heldUntil - Date.now()))
    return measured
  })
}

async function setupNoise(): Promise<string[]> {
  const [environment, foreign, distros] = await Promise.all([windowsEnvironment(), foreignContainers(laptop), runningWslDistros()])
  return [...powerNoise(environment), ...turboNoise(environment), ...foreign.map((container) => `container ${container} is running`), ...distroNoise(distros)]
}

function refusal(what: string, noise: readonly string[], rehearsal: boolean): string | undefined {
  return noise.length > 0 && !rehearsal ? `${what}: ${noise.join('; ')}` : undefined
}

export function refuseNoise(what: string, noise: readonly string[], rehearsal: boolean): void {
  const refused = refusal(what, noise, rehearsal)
  if (refused !== undefined) throw new Error(refused)
}

export async function refuseUnlessSetUp(experiment: string, what: string, rehearsal: boolean): Promise<void> {
  const noise = await setupNoise()
  const refused = refusal(what, noise, rehearsal)
  if (refused === undefined) return
  writeRaw(experiment, `refused-${String(Date.now())}`, { refused: what, noise })
  throw new Error(refused)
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
    judge: async (window: Timed, reference: ClockReference | null, ownWindowsPercent = 0) => {
      const quiet = quietIn(window)
      const stats = ownWindowsPercent > 0 ? withoutOwnLoad(quiet, ownWindowsPercent) : quiet
      const setup = await setupNoise()
      return { stats, setup, noise: [...noiseDuring(stats, reference), ...setup] }
    },
    quietBefore: (rehearsal: boolean) =>
      untilQuiet(async () => {
        const pressure = vmSamples(vm.samples).at(-1)
        if (!pressure) throw new Error('the VM sampler had no reading by the time the lab settled')
        return [...(await setupNoise()), ...processNoise(await windowsProcesses()), ...pressureNoise(pressure)]
      }, rehearsal),
    readings: () => ({ windows: windows.samples, vm: vm.samples }),
    stop: () => allSucceeded([windows.stop(), vm.stop()]),
  }
}
