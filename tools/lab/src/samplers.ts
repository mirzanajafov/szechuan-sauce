import { type ChildProcessByStdio, spawn } from 'node:child_process'
import { availableParallelism } from 'node:os'
import { createInterface } from 'node:readline'
import type { Readable } from 'node:stream'
import { longestGap, parseSlotSample, redisKeysOf, type SlotSample, slotSampleEveryMs, slotSampleScript } from '@szechuan/invariants'
import { fields } from '@szechuan/contracts'
import { type ClockReading, type ClockStep, clockSteps } from './clock-steps.ts'
import { run } from './host.ts'

export interface Sampler<T> {
  samples: T[]
  checkSince(time: number): void
  failure(): Error | undefined
  stop(): Promise<void>
}

export interface WindowsSample {
  at: number
  processorPerformance: number
  outsideVmPercent: number
}

export interface VmReading {
  at: number
  uptimeSeconds: number
  othersUsec: number
  othersIoBytes: number
  cpuSome: number
  ioSome: number
  labUsec: Record<string, number>
}

export interface VmSample {
  at: number
  othersCores: number
  othersIoMBps: number
  cpuSome: number
  ioSome: number
  labCores: Record<string, number>
}

export interface ServerSnapshot {
  at: number
  loadAverage: number
  cpuSome: number
  ioSome: number
  othersCores: number
}

const windowsCounters = [
  String.raw`\Processor Information(_Total)\% Processor Performance`,
  String.raw`\Processor(_Total)\% Processor Time`,
  String.raw`\Process(vmmemWSL)\% Processor Time`,
]

export function childSampler<T extends { at: number }>(
  name: string,
  intervalSeconds: number,
  child: ChildProcessByStdio<null, Readable, null>,
  parse: (line: string, at: number) => T | undefined,
  stop: () => Promise<void>,
): Sampler<T> {
  const samples: T[] = []
  let failure: Error | undefined
  let stopping = false
  child.on('error', (error) => {
    if (!stopping) failure = error
  })
  child.on('exit', (status, signal) => {
    if (!stopping) failure ??= new Error(`the process exited with ${String(status ?? signal)}`)
  })
  createInterface({ input: child.stdout }).on('line', (line) => {
    const parsed = parse(line, Date.now())
    if (parsed) samples.push(parsed)
  })
  return {
    samples,
    failure: () => failure,
    checkSince: (time) => {
      if (failure) throw new Error(`the ${name} sampler failed`, { cause: failure })
      const gap = longestGap(
        samples.map((sample) => sample.at),
        time,
        Date.now(),
      )
      if (gap > 3 * intervalSeconds * 1000)
        throw new Error(`the ${name} sampler went ${String(Math.round(gap / 1000))} s without a reading since ${new Date(time).toISOString()}`)
    },
    stop: () => {
      stopping = true
      return stop()
    },
  }
}

export interface CounterSample {
  at: number
  values: number[]
}

export function parseCounters(line: string, at: number, counters: number): CounterSample | undefined {
  const values = [...line.matchAll(/"([^"]*)"/g)].slice(1).map((match) => (match[1]?.trim() ? Number(match[1]) : Number.NaN))
  if (values.length !== counters || values.some((value) => Number.isNaN(value) || value < 0)) return undefined
  return { at, values }
}

export function windowsSampleOf({ at, values }: CounterSample, logicalProcessors: number): WindowsSample {
  const [performance = 0, total = 0, vm = 0] = values
  return { at, processorPerformance: performance, outsideVmPercent: total - vm / logicalProcessors }
}

export function startCounterSampler<T extends { at: number }>(
  name: string,
  counters: readonly string[],
  intervalSeconds: number,
  project: (sample: CounterSample) => T,
): Sampler<T> {
  const typeperf = spawn('typeperf', [...counters, '-si', String(intervalSeconds)], { stdio: ['ignore', 'pipe', 'inherit'] })
  return childSampler(
    name,
    intervalSeconds,
    typeperf,
    (line, at) => {
      const sample = parseCounters(line, at, counters.length)
      return sample && project(sample)
    },
    () => {
      typeperf.kill()
      return Promise.resolve()
    },
  )
}

export function startWindowsSampler(intervalSeconds: number): Sampler<WindowsSample> {
  const logicalProcessors = availableParallelism()
  return startCounterSampler('Windows', windowsCounters, intervalSeconds, (sample) => windowsSampleOf(sample, logicalProcessors))
}

const ioBytes = `awk '{ for (i = 2; i <= NF; i++) if ($i ~ /^[rw]bytes=/) { split($i, kv, "="); total += kv[2] } } END { printf "%.0f ", total }'`

const othersOnly = (labCgroup: string, file: string) => `for f in /cg/*/${file}; do [ "$f" = /cg${labCgroup}/${file} ] || cat "$f"; done`

const vmScript = (labCgroup: string, intervalSeconds: number) => `while :; do
awk '{ printf "%s ", $1 }' /proc/uptime
${othersOnly(labCgroup, 'cpu.stat')} | awk '/^usage_usec/ { total += $2 } END { printf "%.0f ", total }'
${othersOnly(labCgroup, 'io.stat')} | ${ioBytes}
awk '/^some/ { split($2, kv, "="); printf "%s ", kv[2] }' /proc/pressure/cpu /proc/pressure/io
for d in /cg${labCgroup}/*/; do grep -qx 'populated 1' "$d/cgroup.events" 2> /dev/null || continue; n=\${d%/}; awk -v n="\${n##*/}" '/^usage_usec/ { printf "%s=%s ", n, $2 }' "$d/cpu.stat"; done
echo
sleep ${String(intervalSeconds)}
done`

export function parseVmReading(line: string, at: number): VmReading | undefined {
  const tokens = line.trim().split(/\s+/)
  const values = tokens.slice(0, 5).map(Number)
  const lab = tokens.slice(5).map((token) => /^([\w.-]+)=(\d+)$/.exec(token))
  if (values.length !== 5 || values.some(Number.isNaN) || lab.some((match) => match === null)) return undefined
  const [uptimeSeconds = 0, othersUsec = 0, othersIoBytes = 0, cpuSome = 0, ioSome = 0] = values
  const labUsec = Object.fromEntries(lab.flatMap((match) => (match?.[1] && match[2] ? [[match[1], Number(match[2])]] : [])))
  return { at, uptimeSeconds, othersUsec, othersIoBytes, cpuSome, ioSome, labUsec }
}

export function vmSamples(readings: readonly VmReading[]): VmSample[] {
  return readings.slice(1).flatMap((next, index) => {
    const previous = readings[index]
    if (!previous) return []
    const seconds = next.uptimeSeconds - previous.uptimeSeconds
    const othersUsec = next.othersUsec - previous.othersUsec
    const othersBytes = next.othersIoBytes - previous.othersIoBytes
    const labCores = Object.fromEntries(
      Object.entries(next.labUsec).flatMap(([container, usec]) => {
        const before = previous.labUsec[container]
        return before === undefined || usec < before ? [] : [[container, (usec - before) / 1e6 / seconds]]
      }),
    )
    return [
      { at: next.at, othersCores: othersUsec / 1e6 / seconds, othersIoMBps: othersBytes / 1e6 / seconds, cpuSome: next.cpuSome, ioSome: next.ioSome, labCores },
    ]
  })
}

interface SamplerContainer {
  name: string
  label: string
  image: string
  cgroup: string
}

function samplerRun(container: SamplerContainer, options: readonly string[]): string[] {
  return [
    'run',
    '--rm',
    '--log-driver',
    'none',
    '--name',
    container.name,
    '--label',
    container.label,
    '--cgroup-parent',
    `${container.cgroup}/${container.name}`,
    ...options,
    container.image,
  ]
}

export function vmSamplerCommand(container: SamplerContainer, intervalSeconds: number): string[] {
  return [...samplerRun(container, ['--cgroupns=host', '-v', '/sys/fs/cgroup:/cg:ro']), 'sh', '-c', vmScript(container.cgroup, intervalSeconds)]
}

function containerSampler<T extends { at: number }>(
  name: string,
  intervalSeconds: number,
  container: string,
  command: readonly string[],
  parse: (line: string, at: number) => T | undefined,
): Sampler<T> {
  const docker = spawn('docker', command, { stdio: ['ignore', 'pipe', 'inherit'] })
  const closed = new Promise<void>((resolve) => {
    docker.on('close', () => {
      resolve()
    })
  })
  return childSampler(name, intervalSeconds, docker, parse, async () => {
    try {
      await run('docker', ['rm', '-f', container])
    } finally {
      docker.kill()
      await closed
    }
  })
}

export interface HealthTarget {
  name: string
  url: string
}

export interface HealthSample {
  target: string
  sentAt: number
  at: number
  ok: boolean
  status: number | null
  error: string | null
}

export interface ContainerSampling<T> {
  samples: readonly T[]
  failure(): string | undefined
  stop(): Promise<void>
}

function sampling<T>(sampler: Sampler<T>): ContainerSampling<T> {
  return { samples: sampler.samples, failure: () => sampler.failure()?.message, stop: () => sampler.stop() }
}

export type HealthProbe = ContainerSampling<HealthSample>

const healthEveryMs = 50
export const healthTimeoutMs = 2000

const healthScript = `const report = (target, sentAt, [ok, status, error]) => console.log(JSON.stringify({ target, sentAt, receivedAt: Date.now(), ok, status, error }))
const ask = ({ name, url }) => {
  const sentAt = Date.now()
  fetch(url, { signal: AbortSignal.timeout(${String(healthTimeoutMs)}) })
    .then(async (response) => {
      await response.arrayBuffer()
      return [response.ok, response.status, null]
    })
    .catch((failure) => [false, null, String(failure?.cause?.code ?? failure?.name ?? failure)])
    .then((answer) => report(name, sentAt, answer))
}
for (const target of JSON.parse(process.argv[1])) setInterval(() => ask(target), ${String(healthEveryMs)})`

export function healthProbeCommand(container: SamplerContainer & { network: string }, cpus: string, targets: readonly HealthTarget[]): string[] {
  return [...samplerRun(container, ['--network', container.network, '--cpuset-cpus', cpus]), 'node', '-e', healthScript, JSON.stringify(targets)]
}

export function parseHealthSample(line: string): HealthSample | undefined {
  try {
    const { target, sentAt, receivedAt, ok, status, error } = fields(JSON.parse(line)) ?? {}
    if (typeof target !== 'string' || typeof sentAt !== 'number' || typeof receivedAt !== 'number' || typeof ok !== 'boolean') return undefined
    return { target, sentAt, at: receivedAt, ok, status: typeof status === 'number' ? status : null, error: typeof error === 'string' ? error : null }
  } catch {
    return undefined
  }
}

export function startHealthProbe(container: SamplerContainer & { network: string }, cpus: string, targets: readonly HealthTarget[]): HealthProbe {
  return sampling(containerSampler('health', healthEveryMs / 1000, container.name, healthProbeCommand(container, cpus, targets), parseHealthSample))
}

export function startVmSampler(container: SamplerContainer, intervalSeconds: number): Sampler<VmReading> {
  return containerSampler('VM', intervalSeconds, container.name, vmSamplerCommand(container, intervalSeconds), parseVmReading)
}

const snapshotScript = `cat /proc/loadavg; awk '/^some/ { split($2, kv, "="); print kv[2] }' /proc/pressure/cpu /proc/pressure/io; docker stats --no-stream --format '{{.Name}} {{.CPUPerc}}'`

export function parseServerSnapshot(output: string, at: number, ours: (container: string) => boolean): ServerSnapshot {
  const [load = '', cpuSome = '', ioSome = '', ...containers] = output.trim().split('\n')
  const othersPercent = containers
    .map((line) => line.trim().split(/\s+/))
    .filter(([name = '']) => !ours(name))
    .map(([, percent = '']) => Number.parseFloat(percent))
    .filter((percent) => !Number.isNaN(percent))
    .reduce((total, percent) => total + percent, 0)
  const values = [Number.parseFloat(load), Number.parseFloat(cpuSome), Number.parseFloat(ioSome), othersPercent / 100]
  if (values.some(Number.isNaN)) throw new Error(`cannot read the server snapshot: ${output}`)
  const [loadAverage = 0, cpu = 0, io = 0, othersCores = 0] = values
  return { at, loadAverage, cpuSome: cpu, ioSome: io, othersCores }
}

export async function serverSnapshot(server: string, ours: (container: string) => boolean): Promise<ServerSnapshot> {
  return parseServerSnapshot(await run('ssh', [server, snapshotScript]), Date.now(), ours)
}

interface RedisSamplerContainer extends SamplerContainer {
  network: string
  redis: string
}

const reconnectAfterSeconds = 0.05
const connectTimeoutSeconds = 0.1

function nextToRedis(container: RedisSamplerContainer, redisAddress: string, cpus: string): string[] {
  return ['--network', container.network, '--add-host', `${container.redis}:${redisAddress}`, '--cpuset-cpus', cpus]
}

export function slotSamplerCommand(container: RedisSamplerContainer, dropId: number, cpus: string, redisAddress: string): string[] {
  const { free, pending } = redisKeysOf(dropId)
  return [
    ...samplerRun(container, nextToRedis(container, redisAddress, cpus)),
    'sh',
    '-c',
    `while :; do redis-cli "$@"; sleep ${String(reconnectAfterSeconds)}; done`,
    'sh',
    '-h',
    container.redis,
    '-t',
    String(connectTimeoutSeconds),
    '--json',
    '-r',
    '-1',
    '-i',
    String(slotSampleEveryMs / 1000),
    'EVAL',
    slotSampleScript,
    '2',
    free,
    pending,
  ]
}

export function parseSlotSampleLine(line: string): SlotSample | undefined {
  try {
    return parseSlotSample(JSON.parse(line))
  } catch {
    return undefined
  }
}

interface SlotSampler {
  samples: readonly SlotSample[]
  stop(): Promise<void>
  failure(): string | undefined
  firstRejected(): string | undefined
}

export function startSlotSampler(container: RedisSamplerContainer, dropId: number, cpus: string, redisAddress: string): SlotSampler {
  let firstRejected: string | undefined
  let stopping = false
  const sampler = containerSampler('slot', slotSampleEveryMs / 1000, container.name, slotSamplerCommand(container, dropId, cpus, redisAddress), (line) => {
    const sample = parseSlotSampleLine(line)
    if (!sample && !stopping) firstRejected ??= line
    return sample
  })
  return {
    samples: sampler.samples,
    stop: () => {
      stopping = true
      return sampler.stop()
    },
    failure: () => sampler.failure()?.message,
    firstRejected: () => firstRejected,
  }
}

export const activitySampleEveryMs = 100

export interface ActivityRow {
  at: number
  postgresAt: number
  backends: number
  oldestTransactionMs: number
  backendType: string
  state: string
  waitType: string
  wait: string
  work: string
}

interface PostgresSamplerContainer extends SamplerContainer {
  network: string
  postgres: string
  user: string
  password: string
  maintenance: string
}

const activityQuery = [
  'WITH c AS (SELECT clock_timestamp() AS now)',
  'SELECT (extract(epoch FROM c.now) * 1000)::bigint, count(*), coalesce(max((extract(epoch FROM c.now - xact_start) * 1000)::bigint), 0),',
  "backend_type, coalesce(state, ''), coalesce(wait_event_type, ''), coalesce(wait_event, ''),",
  "CASE WHEN backend_type = 'autovacuum worker' THEN coalesce(datname, '') || ' ' || query ELSE '' END",
  "FROM pg_stat_activity, c WHERE pid <> pg_backend_pid() AND (backend_type <> 'client backend' OR datname = :'db')",
  `GROUP BY c.now, 4, 5, 6, 7, 8 \\watch ${String(activitySampleEveryMs / 1000)}`,
].join(' ')

export function activitySamplerCommand(container: PostgresSamplerContainer, database: string, cpus: string): string[] {
  return [
    ...samplerRun(container, ['--network', container.network, '--cpuset-cpus', cpus, '-e', `PGPASSWORD=${container.password}`]),
    'sh',
    '-c',
    `while :; do printf '%s\\n' "$1" | psql -h "$2" -U "$3" -d "$4" -v db="$5" -qAtX -F '|' 2>&1; sleep ${String(reconnectAfterSeconds)}; done`,
    'sh',
    activityQuery,
    container.postgres,
    container.user,
    container.maintenance,
    database,
  ]
}

export function parseActivityRow(line: string, at: number): ActivityRow | undefined {
  const [postgresAt = '', backends = '', oldest = '', backendType, state, waitType, wait, ...work] = line.split('|')
  if (![postgresAt, backends, oldest].every((value) => /^\d+$/.test(value))) return undefined
  if (backendType === undefined || state === undefined || waitType === undefined || wait === undefined || work.length === 0) return undefined
  return {
    at,
    postgresAt: Number(postgresAt),
    backends: Number(backends),
    oldestTransactionMs: Number(oldest),
    backendType,
    state,
    waitType,
    wait,
    work: work.join('|'),
  }
}

export type ActivitySampler = ContainerSampling<ActivityRow> & { firstRejected(): string | undefined }

export function startActivitySampler(container: PostgresSamplerContainer, database: string, cpus: string): ActivitySampler {
  let firstRejected: string | undefined
  const sampler = containerSampler('activity', activitySampleEveryMs / 1000, container.name, activitySamplerCommand(container, database, cpus), (line, at) => {
    const row = parseActivityRow(line, at)
    if (!row && line.trim() !== '') firstRejected ??= line
    return row
  })
  return { ...sampling(sampler), firstRejected: () => firstRejected }
}

interface AofSidecarContainer extends RedisSamplerContainer {
  volume: string
  file: string
}

export interface AofRecord {
  at: number
  size: number
  modifiedAt: number
}

const aofSampleEveryMs = 100

export function aofSamplerCommand(container: AofSidecarContainer, cpus: string, redisAddress: string): string[] {
  return [
    ...samplerRun(container, [...nextToRedis(container, redisAddress, cpus), '-v', `${container.volume}:/data`]),
    'sh',
    '-c',
    `while :; do stat -c '%s %y' ${container.file} 2>/dev/null || echo missing; sleep ${String(aofSampleEveryMs / 1000)}; done`,
  ]
}

export function parseAofRecord(line: string, at: number): AofRecord | undefined {
  const match = /^(\d+) (\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)(\.\d+)? \+0000$/.exec(line.trim())
  if (!match) return undefined
  const [, size = '', day = '', time = '', fraction = ''] = match
  return { at, size: Number(size), modifiedAt: Date.parse(`${day}T${time}Z`) + Number(fraction || 0) * 1000 }
}

export interface AofSampler {
  records: readonly AofRecord[]
  failure(): string | undefined
}

export function startAofSampler(container: AofSidecarContainer, cpus: string, redisAddress: string): AofSampler {
  const sampler = containerSampler('AOF', aofSampleEveryMs / 1000, container.name, aofSamplerCommand(container, cpus, redisAddress), parseAofRecord)
  return { records: sampler.samples, failure: () => sampler.failure()?.message }
}

export interface ClockRecord {
  readingCount: number
  longestGapMs: number | null
  gapUnknown: string | null
  steps: ClockStep[]
  sampler: string
}

export type WindowEnd = { at: number } | { unread: string }

interface ClockSampler {
  readings: readonly ClockReading[]
  stop(): Promise<void>
  failure(): string | undefined
}

const clockSampleEveryMs = 10
const tightReadNs = 5000
const readTries = 10

const clockScript = `import time
read, wall, steady = time.clock_gettime_ns, time.CLOCK_REALTIME, time.CLOCK_MONOTONIC
first = None
while True:
    tightest = None
    for _ in range(${String(readTries)}):
        before = read(steady)
        now = read(wall)
        after = read(steady)
        if tightest is None or after - before < tightest[2] - tightest[0]:
            tightest = (before, now, after)
        if after - before < ${String(tightReadNs)}:
            break
    before, now, after = tightest
    offset = now - (before + after) // 2
    first = offset if first is None else first
    print(now // 1000, offset - first, after - before, flush=True)
    time.sleep(${String(clockSampleEveryMs / 1000)})`

export function clockSamplerCommand(container: SamplerContainer, cpus: string): string[] {
  return [...samplerRun(container, ['--cpuset-cpus', cpus]), 'python3', '-c', clockScript]
}

export function parseClockReading(line: string): ClockReading | undefined {
  const values = line.trim().split(/\s+/).map(Number)
  if (values.length !== 3 || !values.every(Number.isSafeInteger)) return undefined
  const [wallUs = 0, offsetNs = 0, readNs = 0] = values
  return { at: wallUs / 1000, offsetNs, readNs }
}

export function stopOutcome(stopping: Promise<void>): Promise<string> {
  return stopping.then(
    () => 'stopped',
    (reason: unknown) => `could not be stopped: ${String(reason)}`,
  )
}

export function stoppedOnce(stop: () => Promise<void>): () => Promise<string> {
  let stopping: Promise<string> | undefined
  return () => (stopping ??= stopOutcome(stop()))
}

export function samplerEnd(stop: string, failure: string | undefined): string {
  return failure === undefined ? stop : `failed: ${failure}`
}

export function clockRecord(readings: readonly ClockReading[], from: number, end: WindowEnd, sampler: string): ClockRecord {
  if ('at' in end && end.at <= from) return { readingCount: 0, longestGapMs: null, gapUnknown: 'the run ended before its window opened', steps: [], sampler }
  const to = 'at' in end ? end.at : Math.max(from, readings.at(-1)?.at ?? from)
  const inWindow = readings.filter(({ at }) => at >= from && at <= to)
  return {
    readingCount: inWindow.length,
    longestGapMs: longestGap(
      inWindow.map(({ at }) => at),
      from,
      to,
    ),
    gapUnknown: 'unread' in end ? `${end.unread}, so the gap only runs to the last reading` : null,
    steps: clockSteps(readings),
    sampler,
  }
}

export function wallClockOnce(sampler: ClockSampler, from: number): (end: () => Promise<number>) => Promise<ClockRecord> {
  let record: Promise<ClockRecord> | undefined
  return (end) =>
    (record ??= (async () => {
      const windowEnd = await end().then(
        (at): WindowEnd => ({ at }),
        (reason: unknown): WindowEnd => ({ unread: `the VM's clock could not be read: ${String(reason)}` }),
      )
      const readings = [...sampler.readings]
      const stop = await stopOutcome(sampler.stop())
      return clockRecord(readings, from, windowEnd, samplerEnd(stop, sampler.failure()))
    })())
}

export function rawClockReadings(readings: readonly ClockReading[]): [number, number, number][] {
  return readings.map(({ at, offsetNs, readNs }) => [Math.round(at * 1000), offsetNs, readNs])
}

export function startClockSampler(container: SamplerContainer, cpus: string): ClockSampler {
  const sampler = containerSampler('clock', clockSampleEveryMs / 1000, container.name, clockSamplerCommand(container, cpus), parseClockReading)
  return { readings: sampler.samples, stop: () => sampler.stop(), failure: () => sampler.failure()?.message }
}
