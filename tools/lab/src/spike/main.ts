import { setTimeout as sleep } from 'node:timers/promises'
import { connectionsPerInstance } from '@szechuan/loadgen'
import { committedCode, dockerInfo, imageIds, type LaptopEnvironment, type WindowsEnvironment, windowsEnvironment, windowsProcesses } from '../environment.ts'
import { type Host, laptop, overSsh } from '../host.ts'
import { buildFromCommit, missingImages, pull, removeImages, upload } from '../images.ts'
import { holdingLab } from '../lock.ts'
import { progress, writeRaw, writeSummary } from '../output.ts'
import { busyProcesses, powerNoise } from '../quiet.ts'
import { type ServerSnapshot, serverSnapshot, startVmSampler, startWindowsSampler, vmSamples } from '../samplers.ts'
import { allSucceeded, cleaningUp } from '../settle.ts'
import {
  apiOrigins,
  createNetwork,
  defaultDatabase,
  images,
  label,
  labVmSampler,
  pinPostgres,
  postgresSettings,
  publicImages,
  removeSystem,
  requireLayout,
  seriesSplit,
  startApis,
  startPostgres,
  startRedis,
} from '../system.ts'
import type { Timed } from '../timed.ts'
import {
  closedLoopThroughput,
  createReferenceTable,
  durations,
  endpointRate,
  fsyncSecondsPerTest,
  type GeneratorStep,
  generatorStep,
  measureFloors,
  type ReferenceCell,
  referenceCell,
  referenceRate,
} from '../measures.ts'
import { laptopSummary, type Placement, type Repetition, serverSummary } from './report.ts'

const { clientVcpus, cpusets } = seriesSplit
const probeSteps: [number[], number[]][] = [
  [clientVcpus.slice(-1), [1250, 2500, 5000, 7500]],
  [clientVcpus.slice(-2), [2500, 5000, 10_000, 15_000]],
  [clientVcpus, [5000, 10_000, 20_000, 30_000]],
]
const apiInstances = 4
const laptopRepetitions = 10
const serverRepetitions = 3
const idleMs = 60_000
const sampleSeconds = 5

async function startSystem(host: Host, apiInstances: number, cpus?: string): Promise<void> {
  await createNetwork(host)
  await startPostgres(host, cpus)
  await startRedis(host, cpus)
  await startApis(host, apiInstances, defaultDatabase, cpus)
  await createReferenceTable(host)
}

async function idleWindow(): Promise<Timed> {
  const startedAt = Date.now()
  await sleep(idleMs)
  return { startedAt, endedAt: Date.now() }
}

async function repetition(index: number, rate: number): Promise<Repetition> {
  const measuredFloors = await measureFloors(laptop, cpusets.clients)
  const order = index % 2 === 0 ? (['pinned', 'unpinned'] as const) : (['unpinned', 'pinned'] as const)
  const cell = async (placement: Placement) => {
    await pinPostgres(laptop, placement === 'pinned' ? cpusets.system : cpusets.unpinned)
    return referenceCell(laptop, rate, placement === 'pinned' ? cpusets.clients : undefined)
  }
  const first = await cell(order[0])
  const second = await cell(order[1])
  await pinPostgres(laptop, cpusets.system)
  const reference = order[0] === 'pinned' ? { pinned: first, unpinned: second } : { pinned: second, unpinned: first }
  const generator: GeneratorStep[] = []
  for (const [cpus, rates] of probeSteps)
    for (const stepRate of rates) generator.push(await generatorStep(laptop, cpus, stepRate, apiOrigins(apiInstances), connectionsPerInstance))
  return { ...measuredFloors, order, reference, generator }
}

function requirePower(environment: WindowsEnvironment): void {
  const noise = powerNoise(environment)
  if (noise.length > 0) throw new Error(`the spike runs plugged in and in best performance: ${noise.join('; ')}`)
}

async function laptopSeries(environment: LaptopEnvironment): Promise<void> {
  const settings = {
    postgres: postgresSettings,
    cpusets,
    apiInstances,
    repetitions: laptopRepetitions,
    fsyncSecondsPerTest,
    durations,
    endpointRate,
    sampleSeconds,
  }
  const windows = startWindowsSampler(sampleSeconds)
  const vm = startVmSampler(labVmSampler, sampleSeconds)
  const sampledSince = (time: number) => {
    windows.checkSince(time)
    vm.checkSince(time)
  }
  const saveRaw = (measured: object) => {
    writeRaw('spike', 'laptop', { ...measured, windows: windows.samples, vm: vm.samples })
  }
  await cleaningUp(async () => {
    await startSystem(laptop, apiInstances, cpusets.system)
    progress('system up, reading the idle machine')
    const idleBefore = await idleWindow()
    const busiestAtIdle = busyProcesses(await windowsProcesses())
    const calibration = await closedLoopThroughput(laptop, cpusets.clients)
    const rate = referenceRate(calibration)
    progress(`calibrated at ${String(calibration)} tps, open loop at ${String(rate)}`)
    sampledSince(idleBefore.startedAt)
    const repetitions: Repetition[] = []
    const record = { environment, sampleSeconds, settings, idleBefore, busiestAtIdle, calibration, rate, repetitions }
    for (let index = 0; index < laptopRepetitions; index += 1) {
      const startedAt = Date.now()
      repetitions.push(await repetition(index, rate))
      saveRaw(record)
      sampledSince(startedAt)
      requirePower(await windowsEnvironment())
      progress(`repetition ${String(index + 1)} of ${String(laptopRepetitions)} done`)
    }
    const finished = { ...record, idleAfter: await idleWindow() }
    saveRaw(finished)
    sampledSince(finished.idleAfter.startedAt)
    writeSummary('spike', 'laptop', laptopSummary(finished, windows.samples, vmSamples(vm.samples)))
    progress('written')
  }, [() => windows.stop(), () => vm.stop()])
}

async function onLaptop(): Promise<void> {
  const commit = await committedCode()
  const windowsFacts = await windowsEnvironment()
  requirePower(windowsFacts)
  const info = await dockerInfo(laptop)
  requireLayout(info)
  await removeSystem(laptop)
  await cleaningUp(async () => {
    await pull(laptop, await missingImages(laptop, publicImages))
    await allSucceeded([buildFromCommit('api', commit), buildFromCommit('loadgen', commit)])
    await laptopSeries({ ...windowsFacts, docker: info, images: await imageIds(laptop, [...publicImages, images.api, images.loadgen]), commit })
  }, [() => removeSystem(laptop), () => removeImages(laptop, [images.api, images.loadgen])])
}

async function onServer(server: string): Promise<void> {
  const commit = await committedCode()
  const host = overSsh(server)
  const ours = (container: string) => container.startsWith(label)
  await removeSystem(host)
  const missing = await missingImages(host, publicImages)
  await cleaningUp(async () => {
    await buildFromCommit('api', commit)
    await upload(server, images.api)
    await pull(host, missing)
    const environment = { docker: await dockerInfo(host), images: await imageIds(host, [...publicImages, images.api]), commit }
    const settings = { postgres: postgresSettings, cpusets: null, repetitions: serverRepetitions, fsyncSecondsPerTest, durations, endpointRate }
    const snapshots: ServerSnapshot[] = [await serverSnapshot(server, ours)]
    await startSystem(host, 1)
    progress('system up on the server')
    const measuredFloors = await measureFloors(host)
    snapshots.push(await serverSnapshot(server, ours))
    const calibration = await closedLoopThroughput(host)
    const rate = referenceRate(calibration)
    const cells: ReferenceCell[] = []
    const record = { environment, settings, floors: measuredFloors, calibration, rate, cells, snapshots }
    for (let index = 0; index < serverRepetitions; index += 1) {
      cells.push(await referenceCell(host, rate))
      snapshots.push(await serverSnapshot(server, ours))
      writeRaw('spike', 'server', record)
      progress(`server repetition ${String(index + 1)} of ${String(serverRepetitions)} done`)
    }
    writeSummary('spike', 'server', serverSummary(record))
    progress('written')
  }, [() => removeSystem(host), () => removeImages(host, [images.api, ...missing]), () => removeImages(laptop, [images.api])])
}

const [where, server] = process.argv.slice(2)
if (where === 'laptop') await holdingLab(onLaptop)
else if (where === 'server' && server) await holdingLab(() => onServer(server))
else throw new Error('usage: main.ts laptop | main.ts server <ssh host>')
