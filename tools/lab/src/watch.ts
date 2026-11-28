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

interface BusyReading {
  afterMs: number
  noise: string[]
}

interface QuietBefore {
  noise: string[]
  waitedMs: number
  busyWhileWaiting: BusyReading[]
}

export async function untilQuiet(
  read: { setup: () => Promise<string[]>; busy: () => Promise<string[]> },
  { waitMs = quietWaitMs, pollMs = quietPollMs, now = Date.now, pause = (ms: number) => sleep(ms) } = {},
): Promise<QuietBefore> {
  const readFrom = now()
  const [setup, first] = await Promise.all([read.setup(), read.busy()])
  const startedAt = now()
  const pollTakesMs = pollMs + startedAt - readFrom
  const busyWhileWaiting: BusyReading[] = []
  let busy = first
  for (;;) {
    const waitedMs = now() - startedAt
    if (setup.length > 0 || busy.length === 0 || waitedMs + pollTakesMs > waitMs) return { noise: [...setup, ...busy], waitedMs, busyWhileWaiting }
    busyWhileWaiting.push({ afterMs: waitedMs, noise: busy })
    await pause(pollMs)
    busy = await read.busy()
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

function refuseRecorded(experiment: string, what: string, noise: readonly string[], rehearsal: boolean, record: object = {}): void {
  const refused = refusal(what, noise, rehearsal)
  if (refused === undefined) return
  writeRaw(experiment, `refused-${String(Date.now())}`, { refused: what, noise, ...record })
  throw new Error(refused)
}

export async function refuseUnlessSetUp(experiment: string, what: string, rehearsal: boolean): Promise<void> {
  refuseRecorded(experiment, what, await setupNoise(), rehearsal)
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
  const busyNoise = async () => {
    const polledAt = Date.now()
    const processes = await windowsProcesses()
    vm.checkSince(polledAt)
    const pressure = vmSamples(vm.samples).at(-1)
    if (!pressure || pressure.at < polledAt) throw new Error(`the VM sampler had no reading since ${new Date(polledAt).toISOString()}`)
    return [...processNoise(processes), ...pressureNoise(pressure)]
  }
  return {
    quietIn,
    judge: async (window: Timed, reference: ClockReference | null, ownWindowsPercent = 0) => {
      const quiet = quietIn(window)
      const stats = ownWindowsPercent > 0 ? withoutOwnLoad(quiet, ownWindowsPercent) : quiet
      const setup = await setupNoise()
      return { stats, setup, noise: [...noiseDuring(stats, reference), ...setup] }
    },
    quietBefore: async (experiment: string, rehearsal: boolean) => {
      const { noise, ...settle } = await untilQuiet({ setup: setupNoise, busy: busyNoise }, { waitMs: rehearsal ? 0 : quietWaitMs })
      refuseRecorded(experiment, "the laptop isn't quiet", noise, rehearsal, { settle })
      return { before: noise, settle }
    },
    readings: () => ({ windows: windows.samples, vm: vm.samples }),
    stop: () => allSucceeded([windows.stop(), vm.stop()]),
  }
}
