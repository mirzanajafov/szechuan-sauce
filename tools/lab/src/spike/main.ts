import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { type Host, laptop, overSsh } from '../host.ts'
import { type ServerSnapshot, serverSnapshot, startVmSampler, startWindowsSampler, vmSamples } from '../samplers.ts'
import { repo } from '../repo.ts'
import { cleaningUp } from '../settle.ts'
import {
  busiestWindowsProcesses,
  committedCode,
  dockerInfo,
  imageIds,
  type LaptopEnvironment,
  type WindowsEnvironment,
  windowsEnvironment,
} from './environment.ts'
import { buildFromCommit, missingImages, pull, removeImages, upload } from './images.ts'
import {
  apiOrigins,
  closedLoopThroughput,
  durations,
  emptyEndpointFloor,
  endpointRate,
  type Floors,
  fsyncFloor,
  type GeneratorStep,
  generatorStep,
  images,
  label,
  pinPostgres,
  type Placement,
  postgresSettings,
  redisFloors,
  type ReferenceCell,
  referenceCell,
  removeSystem,
  type Repetition,
  selectOneFloor,
  startSystem,
  type Timed,
  timed,
} from './measures.ts'
import { laptopSummary, serverSummary } from './report.ts'

const day = new Date().toISOString().slice(0, 10)

const vcpus = 16
const clientVcpuCount = 4
const clientVcpus = Array.from({ length: clientVcpuCount }, (_, index) => vcpus - clientVcpuCount + index)
const systemCpus = `0-${String(vcpus - clientVcpuCount - 1)}`
const clientCpus = clientVcpus.join(',')
const allCpus = `0-${String(vcpus - 1)}`
const probeSteps: [number[], number[]][] = [
  [clientVcpus.slice(-1), [1250, 2500, 5000, 7500]],
  [clientVcpus.slice(-2), [2500, 5000, 10_000, 15_000]],
  [clientVcpus, [5000, 10_000, 20_000, 30_000]],
]
const apiInstances = 4
const laptopRepetitions = 10
const serverRepetitions = 3
const fsyncSecondsPerTest = 2
const idleMs = 60_000
const sampleSeconds = 5
const dockerfiles = { api: 'apps/api/Dockerfile', loadgen: 'tools/loadgen/Dockerfile' }
const publicImages = [images.postgres, images.redis, images.k6]

function progress(message: string): void {
  process.stderr.write(`${new Date().toISOString()} ${message}\n`)
}

function writeInto(directory: string, file: string, contents: string): void {
  const path = join(repo, directory, day)
  mkdirSync(path, { recursive: true })
  writeFileSync(join(path, file), contents)
}

function writeRaw(name: string, measured: unknown): void {
  writeInto('bench/raw/spike', `${name}.json`, JSON.stringify(measured))
}

function writeSummary(name: string, summary: unknown): void {
  writeInto('bench/results/spike', `${name}.json`, `${JSON.stringify(summary, null, 2)}\n`)
}

async function idleWindow(): Promise<Timed> {
  const startedAt = Date.now()
  await sleep(idleMs)
  return { startedAt, endedAt: Date.now() }
}

async function floors(host: Host, cpus?: string): Promise<Floors> {
  return {
    fsync: await timed(() => fsyncFloor(host, fsyncSecondsPerTest)),
    selectOne: await timed(() => selectOneFloor(host, cpus)),
    emptyEndpoint: await timed(() => emptyEndpointFloor(host, cpus)),
    redis: await timed(() => redisFloors(host, cpus)),
  }
}

async function repetition(index: number, rate: number): Promise<Repetition> {
  const measuredFloors = await floors(laptop, clientCpus)
  const order = index % 2 === 0 ? (['pinned', 'unpinned'] as const) : (['unpinned', 'pinned'] as const)
  const cell = async (placement: Placement) => {
    await pinPostgres(laptop, placement === 'pinned' ? systemCpus : allCpus)
    return referenceCell(laptop, rate, placement === 'pinned' ? clientCpus : undefined)
  }
  const first = await cell(order[0])
  const second = await cell(order[1])
  await pinPostgres(laptop, systemCpus)
  const reference = order[0] === 'pinned' ? { pinned: first, unpinned: second } : { pinned: second, unpinned: first }
  const generator: GeneratorStep[] = []
  for (const [cpus, rates] of probeSteps) for (const stepRate of rates) generator.push(await generatorStep(laptop, cpus, stepRate, apiOrigins(apiInstances)))
  return { ...measuredFloors, order, reference, generator }
}

function requirePower({ pluggedIn, powerMode }: WindowsEnvironment): void {
  if (!pluggedIn || powerMode !== 'best performance')
    throw new Error(`the spike runs plugged in and in best performance, and the laptop is ${pluggedIn ? 'plugged in' : 'on battery'} in ${powerMode}`)
}

async function laptopSeries(environment: LaptopEnvironment): Promise<void> {
  const settings = {
    postgres: postgresSettings,
    cpusets: { system: systemCpus, clients: clientCpus, unpinned: allCpus },
    apiInstances,
    repetitions: laptopRepetitions,
    fsyncSecondsPerTest,
    durations,
    endpointRate,
    sampleSeconds,
  }
  const windows = startWindowsSampler(sampleSeconds)
  const vm = startVmSampler({ name: 'szechuan-spike-sampler', label, image: images.postgres }, sampleSeconds)
  const sampledSince = (time: number) => {
    windows.checkSince(time)
    vm.checkSince(time)
  }
  const saveRaw = (measured: object) => {
    writeRaw('laptop', { ...measured, windows: windows.samples, vm: vm.samples })
  }
  await cleaningUp(async () => {
    await startSystem(laptop, apiInstances, systemCpus)
    progress('system up, reading the idle machine')
    const idleBefore = await idleWindow()
    const busiestAtIdle = await busiestWindowsProcesses()
    const calibration = await closedLoopThroughput(laptop, clientCpus)
    const rate = Math.round(calibration / 2)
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
    writeSummary('laptop', laptopSummary(finished, windows.samples, vmSamples(vm.samples)))
    progress('written')
  }, [() => windows.stop(), () => vm.stop()])
}

async function onLaptop(): Promise<void> {
  const commit = await committedCode()
  const windowsFacts = await windowsEnvironment()
  requirePower(windowsFacts)
  const info = await dockerInfo(laptop)
  if (info.cpus !== vcpus) throw new Error(`the cpusets are laid out for ${String(vcpus)} vCPUs and Docker has ${String(info.cpus)}`)
  await removeSystem(laptop)
  await cleaningUp(async () => {
    await pull(laptop, await missingImages(laptop, publicImages))
    await buildFromCommit(images.api, dockerfiles.api, commit)
    await buildFromCommit(images.loadgen, dockerfiles.loadgen, commit)
    await laptopSeries({ ...windowsFacts, docker: info, images: await imageIds(laptop, Object.values(images)), commit })
  }, [() => removeSystem(laptop), () => removeImages(laptop, [images.api, images.loadgen])])
}

async function onServer(server: string): Promise<void> {
  const commit = await committedCode()
  const host = overSsh(server)
  const ours = (container: string) => container.startsWith(label)
  await removeSystem(host)
  const missing = await missingImages(host, publicImages)
  await cleaningUp(async () => {
    await buildFromCommit(images.api, dockerfiles.api, commit)
    await upload(server, images.api)
    await pull(host, missing)
    const environment = { docker: await dockerInfo(host), images: await imageIds(host, [...publicImages, images.api]), commit }
    const settings = { postgres: postgresSettings, cpusets: null, repetitions: serverRepetitions, fsyncSecondsPerTest, durations, endpointRate }
    const snapshots: ServerSnapshot[] = [await serverSnapshot(server, ours)]
    await startSystem(host, 1)
    progress('system up on the server')
    const measuredFloors = await floors(host)
    snapshots.push(await serverSnapshot(server, ours))
    const calibration = await closedLoopThroughput(host)
    const rate = Math.round(calibration / 2)
    const cells: ReferenceCell[] = []
    const record = { environment, settings, floors: measuredFloors, calibration, rate, cells, snapshots }
    for (let index = 0; index < serverRepetitions; index += 1) {
      cells.push(await referenceCell(host, rate))
      snapshots.push(await serverSnapshot(server, ours))
      writeRaw('server', record)
      progress(`server repetition ${String(index + 1)} of ${String(serverRepetitions)} done`)
    }
    writeSummary('server', serverSummary(record))
    progress('written')
  }, [() => removeSystem(host), () => removeImages(host, [images.api, ...missing]), () => removeImages(laptop, [images.api])])
}

const [where, server] = process.argv.slice(2)
if (where === 'laptop') await onLaptop()
else if (where === 'server' && server) await onServer(server)
else throw new Error('usage: main.ts laptop | main.ts server <ssh host>')
