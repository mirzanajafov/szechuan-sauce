import { type ChildProcess, spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { type Host, laptop, overSsh, run } from '../host.ts'
import { type ServerSnapshot, serverSnapshot, startVmSampler, startWindowsSampler, type VmSample, vmSamples, type WindowsSample } from '../samplers.ts'
import {
  apiOrigins,
  closedLoopThroughput,
  durations,
  emptyEndpointFloor,
  endpointRate,
  type Fsync,
  fsyncFloor,
  type GeneratorStep,
  generatorStep,
  images,
  label,
  type Latency,
  pinPostgres,
  postgresSettings,
  type Redis,
  redisFloors,
  type ReferenceCell,
  referenceCell,
  removeSystem,
  selectOneFloor,
  startSystem,
  type Timed,
  timed,
} from './measures.ts'
import { decide, firstToLast, generatorCapacity, lagLimitMs, median, quietDuring, spread, spreadLimit, sustained } from './report.ts'

const repo = fileURLToPath(new URL('../../../..', import.meta.url))
const day = new Date().toISOString().slice(0, 10)

const systemCpus = '0-11'
const clientCpus = '12-15'
const allCpus = '0-15'
const probeSteps: [number[], number[]][] = [
  [[15], [2500, 5000, 7500, 10_000]],
  [
    [14, 15],
    [5000, 10_000, 15_000, 20_000],
  ],
  [
    [12, 13, 14, 15],
    [10_000, 20_000, 30_000, 40_000],
  ],
]
const apiInstances = 4
const laptopRepetitions = 10
const serverRepetitions = 3
const fsyncSecondsPerTest = 2
const idleMs = 60_000
const sampleSeconds = 5
const powerModes: Record<string, string> = {
  'ded574b5-45a0-4f42-8737-46345c09c238': 'best performance',
  '00000000-0000-0000-0000-000000000000': 'balanced',
  '961cc777-2547-4f9d-8174-7d86181b8a7a': 'best power efficiency',
}

type Placement = 'pinned' | 'unpinned'

interface Floors {
  fsync: Fsync & Timed
  selectOne: Latency & Timed
  emptyEndpoint: Latency & Timed
  redis: Redis & Timed
}

interface Repetition extends Floors {
  order: readonly [Placement, Placement]
  reference: Record<Placement, ReferenceCell>
  generator: GeneratorStep[]
}

interface WindowsEnvironment {
  cpu: unknown
  logicalProcessors: number
  pluggedIn: unknown
  powerMode: string
  maxProcessorState: number
  maxProcessorStateClass1: number | null
}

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

function finished(child: ChildProcess, command: readonly string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (status) => {
      if (status === 0) resolve()
      else reject(new Error(`${command.join(' ')} failed with ${String(status)}`))
    })
  })
}

async function pipe(source: readonly string[], sink: readonly string[]): Promise<void> {
  const [sourceProgram = '', ...sourceArgs] = source
  const [sinkProgram = '', ...sinkArgs] = sink
  const from = spawn(sourceProgram, sourceArgs, { cwd: repo, stdio: ['ignore', 'pipe', 'inherit'] })
  const to = spawn(sinkProgram, sinkArgs, { stdio: ['pipe', 'ignore', 'inherit'] })
  from.stdout.pipe(to.stdin)
  await Promise.all([finished(from, source), finished(to, sink)])
}

async function buildFromHead(image: string, dockerfile: string): Promise<void> {
  await pipe(['git', '-c', 'core.autocrlf=false', 'archive', '--format=tar', 'HEAD'], ['docker', 'build', '--quiet', '--tag', image, '--file', dockerfile, '-'])
}

async function dockerEnvironment(host: Host, used: readonly string[]): Promise<Record<string, string>> {
  const info = await host.docker(['info', '--format', '{{.NCPU}}|{{.MemTotal}}|{{.KernelVersion}}|{{.ServerVersion}}|{{.OperatingSystem}}'])
  const [cpus = '', memoryBytes = '', kernel = '', version = '', system = ''] = info.trim().split('|')
  const ids = (await host.docker(['image', 'inspect', '--format', '{{.Id}}', ...used])).trim().split('\n')
  return { cpus, memoryBytes, kernel, version, system, ...Object.fromEntries(used.map((image, index) => [image, ids[index] ?? ''])) }
}

async function processorStateLimit(setting: string): Promise<number> {
  const query = await run('powercfg', ['/query', 'SCHEME_CURRENT', 'SUB_PROCESSOR', setting])
  const match = /Current AC Power Setting Index: 0x([0-9a-f]+)/i.exec(query)
  if (!match?.[1]) throw new Error(`powercfg printed no AC value for ${setting}: ${query}`)
  return Number.parseInt(match[1], 16)
}

async function windowsEnvironment(): Promise<WindowsEnvironment> {
  const script =
    "[pscustomobject]@{ cpu = (Get-CimInstance Win32_Processor).Name; pluggedIn = (Get-CimInstance -Namespace root\\wmi -ClassName BatteryStatus).PowerOnline; overlay = (Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Power\\User\\PowerSchemes').ActiveOverlayAcPowerScheme } | ConvertTo-Json -Compress"
  const parsed: unknown = JSON.parse(await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', script]))
  const facts = typeof parsed === 'object' && parsed !== null ? Object.fromEntries(Object.entries(parsed)) : {}
  const overlay = typeof facts.overlay === 'string' ? facts.overlay : ''
  return {
    cpu: facts.cpu,
    logicalProcessors: availableParallelism(),
    pluggedIn: facts.pluggedIn,
    powerMode: powerModes[overlay] ?? overlay,
    maxProcessorState: await processorStateLimit('PROCTHROTTLEMAX'),
    maxProcessorStateClass1: await processorStateLimit('PROCTHROTTLEMAX1').catch(() => null),
  }
}

async function busiestWindowsProcesses(): Promise<unknown> {
  const processors = String(availableParallelism())
  const script = `ConvertTo-Json -Compress -InputObject @((Get-Counter '\\Process(*)\\% Processor Time' -SampleInterval 10 -MaxSamples 1).CounterSamples | Where-Object { $_.InstanceName -notin @('_total', 'idle') -and $_.CookedValue / ${processors} -gt 1 } | ForEach-Object { [pscustomobject]@{ name = $_.InstanceName; percentOfMachine = [math]::Round($_.CookedValue / ${processors}, 1) } })`
  return JSON.parse((await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', script])).trim() || '[]')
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

const floorsOf = (each: Floors) => ({
  fsyncUsecsPerOp: each.fsync.usecsPerOp,
  selectOne: { p50Ms: each.selectOne.p50Ms, p99Ms: each.selectOne.p99Ms },
  emptyEndpoint: { p50Ms: each.emptyEndpoint.p50Ms, p99Ms: each.emptyEndpoint.p99Ms },
  redis: { pingP50Ms: each.redis.pingP50Ms, emptyLuaP50Ms: each.redis.emptyLuaP50Ms },
})

const floorSpread = (values: readonly number[]) => ({ median: median(values), spread: spread(values) })

function decidingNumbers(cells: readonly ReferenceCell[]) {
  const throughputs = cells.map((cell) => cell.throughput)
  const p50s = cells.map((cell) => cell.openLoop.p50Ms)
  const p99s = cells.map((cell) => cell.openLoop.p99Ms)
  return {
    throughput: { median: median(throughputs), spread: spread(throughputs), firstToLast: firstToLast(throughputs) },
    openLoopP50Ms: { median: median(p50s), spread: spread(p50s), firstToLast: firstToLast(p50s) },
    openLoopP99Ms: { median: median(p99s), spread: spread(p99s) },
  }
}

async function repetition(index: number, rate: number): Promise<Repetition> {
  const host = laptop
  const measuredFloors = await floors(host, clientCpus)
  const order = index % 2 === 0 ? (['pinned', 'unpinned'] as const) : (['unpinned', 'pinned'] as const)
  const cell = async (placement: Placement) => {
    await pinPostgres(host, placement === 'pinned' ? systemCpus : allCpus)
    return referenceCell(host, rate, placement === 'pinned' ? clientCpus : undefined)
  }
  const first = await cell(order[0])
  const second = await cell(order[1])
  await pinPostgres(host, systemCpus)
  const reference = order[0] === 'pinned' ? { pinned: first, unpinned: second } : { pinned: second, unpinned: first }
  const generator: GeneratorStep[] = []
  for (const [cpus, rates] of probeSteps) for (const stepRate of rates) generator.push(await generatorStep(host, cpus, stepRate, apiOrigins(apiInstances)))
  return { ...measuredFloors, order, reference, generator }
}

interface LaptopRun {
  environment: WindowsEnvironment & { docker: Record<string, string>; commit: string }
  calibration: number
  rate: number
  idleBefore: Timed
  idleAfter: Timed
  busiestAtIdle: unknown
  repetitions: Repetition[]
  windows: readonly WindowsSample[]
  others: readonly VmSample[]
}

function laptopSummary({ environment, calibration, rate, idleBefore, idleAfter, busiestAtIdle, repetitions, windows, others }: LaptopRun) {
  const quiet = (window: Timed) => quietDuring(windows, others, window)
  const pinned = decidingNumbers(repetitions.map((each) => each.reference.pinned))
  const unpinned = decidingNumbers(repetitions.map((each) => each.reference.unpinned))
  const performance = repetitions.map(
    (each) =>
      quiet({
        startedAt: Math.min(each.reference.pinned.startedAt, each.reference.unpinned.startedAt),
        endedAt: Math.max(each.reference.pinned.endedAt, each.reference.unpinned.endedAt),
      }).processorPerformanceMean,
  )
  const capacity = generatorCapacity(repetitions.map((each) => each.generator))
  const turboOff = [environment.maxProcessorState, environment.maxProcessorStateClass1].some((limit) => limit !== null && limit < 100)
  const placed = (cell: ReferenceCell) => ({ throughput: cell.throughput, openLoop: cell.openLoop, quiet: quiet(cell) })
  return {
    experiment: 'spike',
    environment,
    settings: {
      postgres: postgresSettings,
      cpusets: { system: systemCpus, clients: clientCpus, unpinned: allCpus },
      apiInstances,
      repetitions: laptopRepetitions,
      fsyncSecondsPerTest,
      durations,
      endpointRate,
      calibrationThroughput: calibration,
      openLoopRate: rate,
      sampleSeconds,
    },
    idle: { before: quiet(idleBefore), after: quiet(idleAfter), busiestWindowsProcessesBefore: busiestAtIdle },
    repetitions: repetitions.map((each, index) => ({
      order: each.order,
      ...floorsOf(each),
      reference: { pinned: placed(each.reference.pinned), unpinned: placed(each.reference.unpinned) },
      processorPerformanceDuringCells: performance[index],
      generator: each.generator,
    })),
    reference: { pinned, unpinned },
    floors: {
      fsyncUsecsPerOp: floorSpread(repetitions.map((each) => each.fsync.usecsPerOp)),
      selectOneP50Ms: floorSpread(repetitions.map((each) => each.selectOne.p50Ms)),
      emptyEndpointP50Ms: floorSpread(repetitions.map((each) => each.emptyEndpoint.p50Ms)),
      redisPingP50Ms: floorSpread(repetitions.map((each) => each.redis.pingP50Ms)),
      redisEmptyLuaP50Ms: floorSpread(repetitions.map((each) => each.redis.emptyLuaP50Ms)),
    },
    thermal: { processorPerformanceFirstToLast: firstToLast(performance), processorPerformanceMin: Math.min(...performance) },
    generator: { lagLimitMs, steps: capacity, sustained: sustained(capacity) },
    decision: { spreadLimit, decidedOn: 'pinned', turboOff, outcome: decide(pinned.throughput.spread, pinned.openLoopP50Ms.spread, turboOff) },
  }
}

async function onLaptop(): Promise<void> {
  const host = laptop
  await removeSystem(host)
  await buildFromHead(images.api, 'apps/api/Dockerfile')
  await buildFromHead(images.loadgen, 'tools/loadgen/Dockerfile')
  const environment = {
    ...(await windowsEnvironment()),
    docker: await dockerEnvironment(host, Object.values(images)),
    commit: (await run('git', ['rev-parse', 'HEAD'])).trim(),
  }
  const windows = startWindowsSampler(sampleSeconds)
  const vm = startVmSampler({ name: 'szechuan-spike-sampler', label, image: images.postgres }, sampleSeconds)
  const repetitions: Repetition[] = []
  let measured: Omit<LaptopRun, 'environment' | 'repetitions' | 'windows' | 'others'>
  try {
    await startSystem(host, apiInstances, systemCpus)
    progress('system up, reading the idle machine')
    const idleBefore = await idleWindow()
    const busiestAtIdle = await busiestWindowsProcesses()
    const calibration = await closedLoopThroughput(host, clientCpus)
    const rate = Math.round(calibration / 2)
    progress(`calibrated at ${String(calibration)} tps, open loop at ${String(rate)}`)
    for (let index = 0; index < laptopRepetitions; index += 1) {
      repetitions.push(await repetition(index, rate))
      progress(`repetition ${String(index + 1)} of ${String(laptopRepetitions)} done`)
    }
    measured = { calibration, rate, idleBefore, idleAfter: await idleWindow(), busiestAtIdle }
  } finally {
    await windows.stop()
    await vm.stop()
    writeRaw('laptop', { windows: windows.samples, vm: vm.samples, repetitions })
    await removeSystem(host)
  }
  writeSummary('laptop', laptopSummary({ ...measured, environment, repetitions, windows: windows.samples, others: vmSamples(vm.samples) }))
  progress('written')
}

async function upload(server: string, image: string): Promise<void> {
  await pipe(['docker', 'save', image], ['ssh', '-C', server, 'docker load'])
}

function busy(snapshots: readonly ServerSnapshot[]) {
  return {
    snapshots,
    othersCoresMedian: median(snapshots.map((snapshot) => snapshot.othersCores)),
    loadAverageMedian: median(snapshots.map((snapshot) => snapshot.loadAverage)),
    cpuSomeMedian: median(snapshots.map((snapshot) => snapshot.cpuSome)),
    ioSomeMedian: median(snapshots.map((snapshot) => snapshot.ioSome)),
  }
}

async function present(host: Host, image: string): Promise<boolean> {
  return (await host.docker(['image', 'ls', '-q', image])).trim() !== ''
}

async function onServer(server: string): Promise<void> {
  const host = overSsh(server)
  const ours = (container: string) => container.startsWith(label)
  await removeSystem(host)
  const pulled = [images.postgres, images.redis, images.k6]
  const missing: string[] = []
  for (const image of pulled) if (!(await present(host, image))) missing.push(image)
  try {
    await buildFromHead(images.api, 'apps/api/Dockerfile')
    await upload(server, images.api)
    for (const image of missing) await host.docker(['pull', '-q', image])
    const environment = { docker: await dockerEnvironment(host, [...pulled, images.api]), commit: (await run('git', ['rev-parse', 'HEAD'])).trim() }
    const snapshots = [await serverSnapshot(server, ours)]
    await startSystem(host, 1)
    progress('system up on the server')
    const measuredFloors = await floors(host)
    snapshots.push(await serverSnapshot(server, ours))
    const calibration = await closedLoopThroughput(host)
    const rate = Math.round(calibration / 2)
    const cells: ReferenceCell[] = []
    for (let index = 0; index < serverRepetitions; index += 1) {
      cells.push(await referenceCell(host, rate))
      snapshots.push(await serverSnapshot(server, ours))
      progress(`server repetition ${String(index + 1)} of ${String(serverRepetitions)} done`)
    }
    writeRaw('server', { snapshots })
    writeSummary('server', {
      experiment: 'spike',
      environment,
      settings: {
        postgres: postgresSettings,
        cpusets: null,
        repetitions: serverRepetitions,
        fsyncSecondsPerTest,
        durations,
        endpointRate,
        calibrationThroughput: calibration,
        openLoopRate: rate,
      },
      floors: floorsOf(measuredFloors),
      repetitions: cells.map((cell) => ({ throughput: cell.throughput, openLoop: cell.openLoop })),
      reference: decidingNumbers(cells),
      busy: busy(snapshots),
    })
    progress('written')
  } finally {
    try {
      await removeSystem(host)
    } finally {
      for (const image of [images.api, ...missing]) if (await present(host, image)) await host.docker(['rmi', image])
    }
  }
}

const [where, server] = process.argv.slice(2)
if (where === 'laptop') await onLaptop()
else if (where === 'server' && server) await onServer(server)
else throw new Error('usage: main.ts laptop | main.ts server <ssh host>')
