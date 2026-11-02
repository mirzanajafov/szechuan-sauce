import { type ChildProcessByStdio, spawn } from 'node:child_process'
import { availableParallelism } from 'node:os'
import { createInterface } from 'node:readline'
import type { Readable } from 'node:stream'
import { parseSlotSample, redisKeysOf, type SlotSample, slotSampleEveryMs, slotSampleScript } from '@szechuan/invariants'
import { run } from './host.ts'

export interface Sampler<T> {
  samples: T[]
  checkSince(time: number): void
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
}

export interface VmSample {
  at: number
  othersCores: number
  othersIoMBps: number
  cpuSome: number
  ioSome: number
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

export function longestGap(times: readonly number[], from: number, to: number): number {
  const bounds = [from, ...times.filter((time) => time > from && time < to), to]
  return Math.max(...bounds.slice(1).map((time, index) => time - (bounds[index] ?? time)))
}

function sampler<T extends { at: number }>(
  name: string,
  intervalSeconds: number,
  child: ChildProcessByStdio<null, Readable, null>,
  parse: (line: string, at: number) => T | undefined,
  stop: () => Promise<void>,
): Sampler<T> {
  const samples: T[] = []
  let failure: Error | undefined
  child.on('error', (error) => {
    failure = error
  })
  child.on('exit', (status, signal) => {
    failure ??= new Error(`the process exited with ${String(status ?? signal)}`)
  })
  createInterface({ input: child.stdout }).on('line', (line) => {
    const parsed = parse(line, Date.now())
    if (parsed) samples.push(parsed)
  })
  return {
    samples,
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
    stop,
  }
}

export function parseTypeperf(line: string, at: number, logicalProcessors: number): WindowsSample | undefined {
  const values = [...line.matchAll(/"([^"]*)"/g)].slice(1).map((match) => (match[1]?.trim() ? Number(match[1]) : Number.NaN))
  if (values.length !== 3 || values.some((value) => Number.isNaN(value) || value < 0)) return undefined
  const [performance = 0, total = 0, vm = 0] = values
  return { at, processorPerformance: performance, outsideVmPercent: total - vm / logicalProcessors }
}

export function startWindowsSampler(intervalSeconds: number): Sampler<WindowsSample> {
  const logicalProcessors = availableParallelism()
  const typeperf = spawn('typeperf', [...windowsCounters, '-si', String(intervalSeconds)], { stdio: ['ignore', 'pipe', 'inherit'] })
  return sampler(
    'Windows',
    intervalSeconds,
    typeperf,
    (line, at) => parseTypeperf(line, at, logicalProcessors),
    () => {
      typeperf.kill()
      return Promise.resolve()
    },
  )
}

const ioBytes = `awk '{ for (i = 2; i <= NF; i++) if ($i ~ /^[rw]bytes=/) { split($i, kv, "="); total += kv[2] } } END { printf "%.0f ", total }'`

const othersOnly = (labCgroup: string, file: string) => `for f in /cg/*/${file}; do [ "$f" = /cg${labCgroup}/${file} ] || cat "$f"; done`

const vmScript = (labCgroup: string, intervalSeconds: number) => `while :; do
awk '{ printf "%s ", $1 }' /proc/uptime
${othersOnly(labCgroup, 'cpu.stat')} | awk '/^usage_usec/ { total += $2 } END { printf "%.0f ", total }'
${othersOnly(labCgroup, 'io.stat')} | ${ioBytes}
awk '/^some/ { split($2, kv, "="); printf "%s ", kv[2] }' /proc/pressure/cpu /proc/pressure/io
echo
sleep ${String(intervalSeconds)}
done`

export function parseVmReading(line: string, at: number): VmReading | undefined {
  const values = line.trim().split(/\s+/).map(Number)
  if (values.length !== 5 || values.some(Number.isNaN)) return undefined
  const [uptimeSeconds = 0, othersUsec = 0, othersIoBytes = 0, cpuSome = 0, ioSome = 0] = values
  return { at, uptimeSeconds, othersUsec, othersIoBytes, cpuSome, ioSome }
}

export function vmSamples(readings: readonly VmReading[]): VmSample[] {
  return readings.slice(1).flatMap((next, index) => {
    const previous = readings[index]
    if (!previous) return []
    const seconds = next.uptimeSeconds - previous.uptimeSeconds
    const othersUsec = next.othersUsec - previous.othersUsec
    const othersBytes = next.othersIoBytes - previous.othersIoBytes
    return [{ at: next.at, othersCores: othersUsec / 1e6 / seconds, othersIoMBps: othersBytes / 1e6 / seconds, cpuSome: next.cpuSome, ioSome: next.ioSome }]
  })
}

interface VmSamplerContainer {
  name: string
  label: string
  image: string
  cgroup: string
}

export function vmSamplerCommand(container: VmSamplerContainer, intervalSeconds: number): string[] {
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
    container.cgroup,
    '--cgroupns=host',
    '-v',
    '/sys/fs/cgroup:/cg:ro',
    container.image,
    'sh',
    '-c',
    vmScript(container.cgroup, intervalSeconds),
  ]
}

export function startVmSampler(container: VmSamplerContainer, intervalSeconds: number): Sampler<VmReading> {
  const docker = spawn('docker', vmSamplerCommand(container, intervalSeconds), { stdio: ['ignore', 'pipe', 'inherit'] })
  return sampler('VM', intervalSeconds, docker, parseVmReading, async () => {
    try {
      await run('docker', ['rm', '-f', container.name])
    } finally {
      docker.kill()
    }
  })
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

interface SlotSamplerContainer {
  name: string
  label: string
  image: string
  cgroup: string
  network: string
  redis: string
}

export interface SlotSampler {
  samples: readonly SlotSample[]
  stop(from: number, to: number): Promise<readonly SlotSample[]>
}

const slotSampleGapMs = 2 * slotSampleEveryMs

export function slotSampleGap(samples: readonly SlotSample[], from: number, to: number): string | undefined {
  const gap = longestGap(
    samples.map((sample) => sample.at),
    from,
    to,
  )
  return gap > slotSampleGapMs ? `the slot sampler went ${String(gap)} ms without a sample` : undefined
}

export function slotSamplerCommand(container: SlotSamplerContainer, dropId: number, cpus: string): string[] {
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
    container.cgroup,
    '--network',
    container.network,
    '--cpuset-cpus',
    cpus,
    container.image,
    'redis-cli',
    '-h',
    container.redis,
    '--json',
    '-r',
    '-1',
    '-i',
    String(slotSampleEveryMs / 1000),
    'EVAL',
    slotSampleScript,
    '2',
    redisKeysOf(dropId).free,
    redisKeysOf(dropId).pending,
  ]
}

export function startSlotSampler(container: SlotSamplerContainer, dropId: number, cpus: string): SlotSampler {
  const docker = spawn('docker', slotSamplerCommand(container, dropId, cpus), { stdio: ['ignore', 'pipe', 'inherit'] })
  const closed = new Promise<void>((resolve) => {
    docker.on('close', () => {
      resolve()
    })
  })
  const samples: SlotSample[] = []
  let failure: unknown
  let stopping = false
  docker.on('error', (error) => {
    failure ??= error
  })
  docker.on('exit', (status, signal) => {
    if (!stopping) failure ??= new Error(`the process exited with ${String(status ?? signal)}`)
  })
  createInterface({ input: docker.stdout }).on('line', (line) => {
    try {
      samples.push(parseSlotSample(JSON.parse(line)))
    } catch (error) {
      if (!stopping) failure ??= error
    }
  })
  return {
    samples,
    async stop(from, to) {
      stopping = true
      try {
        await run('docker', ['rm', '-f', container.name])
      } finally {
        docker.kill()
      }
      await closed
      if (failure) throw new Error('the slot sampler failed', { cause: failure })
      const gap = slotSampleGap(samples, from, to)
      if (gap) throw new Error(gap)
      return samples
    },
  }
}
