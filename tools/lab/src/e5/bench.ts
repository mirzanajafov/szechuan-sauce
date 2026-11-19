import { summarize } from '@szechuan/loadgen'
import { listIn, numberIn, numbersIn, stringIn } from '../json.ts'
import type { CounterSample } from '../samplers.ts'
import { mean } from '../statistics.ts'
import type { Timed } from '../timed.ts'

export interface Work {
  difficulty: number
  subPuzzles: number
  preimageBytes: number
}

export interface Solve {
  hashes: number
  ms: number
}

export interface Solved {
  challenge: string
  difficulty: number
  solution: number[]
}

export interface OpensslLimits {
  leastCpuShare: number
  siblingBusyPercentBelow: number
}

const shaExtensionsBit = 1n << 29n

export const shaExtensionsOff = { OPENSSL_ia32cap: `:~0x${shaExtensionsBit.toString(16)}` }

export const apiCheckScript = `import { readFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { solves } from '/app/dist/room/proof-of-work.js'
const { rounds, solved } = JSON.parse(readFileSync(0, 'utf8'))
const startedAt = performance.now()
for (let round = 0; round < rounds; round += 1) {
  for (const { challenge, difficulty, solution } of solved) {
    if (!solves(challenge, difficulty, solution)) throw new Error('the API refused the solution of ' + challenge)
  }
}
console.log(JSON.stringify({ mode: 'check', checks: rounds * solved.length, ms: performance.now() - startedAt }))`

function benchOutput(output: string, mode: 'solve' | 'solutions' | 'hash' | 'check'): unknown {
  const value: unknown = JSON.parse(output)
  const answered = stringIn(value, 'mode')
  if (answered !== mode) throw new Error(`the bench answered ${answered} when asked to ${mode}`)
  return value
}

function workOf(value: unknown): Work {
  return { difficulty: numberIn(value, 'difficulty'), subPuzzles: numberIn(value, 'subPuzzles'), preimageBytes: numberIn(value, 'preimageBytes') }
}

export function solvesOf(output: string): Work & { solves: Solve[] } {
  const value = benchOutput(output, 'solve')
  return { ...workOf(value), solves: listIn(value, 'solves').map((solve) => ({ hashes: numberIn(solve, 'hashes'), ms: numberIn(solve, 'ms') })) }
}

export function solutionsOf(output: string): Solved[] {
  return listIn(benchOutput(output, 'solutions'), 'solved').map((solved) => ({
    challenge: stringIn(solved, 'challenge'),
    difficulty: numberIn(solved, 'difficulty'),
    solution: numbersIn(solved, 'solution'),
  }))
}

export function checksOf(output: string): { checks: number; ms: number; perCheckUs: number } {
  const value = benchOutput(output, 'check')
  const checks = numberIn(value, 'checks')
  const ms = numberIn(value, 'ms')
  return { checks, ms, perCheckUs: (ms * 1000) / checks }
}

export function hashRateOf(output: string) {
  const value = benchOutput(output, 'hash')
  const workers = listIn(value, 'workers').map((worker) => {
    const hashes = numberIn(worker, 'hashes')
    const startedAt = numberIn(worker, 'startedAt')
    const endedAt = numberIn(worker, 'endedAt')
    return { hashes, startedAt, endedAt, hashesPerSecond: (hashes * 1000) / (endedAt - startedAt) }
  })
  const startedAts = workers.map((worker) => worker.startedAt)
  const endedAts = workers.map((worker) => worker.endedAt)
  return {
    ...workOf(value),
    workers,
    hashesPerSecond: workers.reduce((sum, worker) => sum + worker.hashesPerSecond, 0),
    startSpreadMs: Math.max(...startedAts) - Math.min(...startedAts),
    allRunningMs: Math.min(...endedAts) - Math.max(...startedAts),
  }
}

export function opensslSpeedLine(path: string, processor: number, seconds: number, preimageBytes: number): string {
  const affinity = (1n << BigInt(processor)).toString(16)
  return `/c start "" /b /wait /affinity ${affinity} "${path}" speed -mr -evp sha256 -bytes ${String(preimageBytes)} -seconds ${String(seconds)} 2>&1`
}

export function opensslSpeedOf(output: string, preimageBytes: number): { hashesPerSecond: number; cpuSeconds: number } {
  const bytes = /^\+H:(\d+)\s*$/m.exec(output)?.[1]
  const bytesPerSecond = /^\+F:\d+:sha256:([\d.]+)\s*$/m.exec(output)?.[1]
  const cpuSeconds = /^\+R:\d+:sha256:([\d.]+)\s*$/m.exec(output)?.[1]
  if (bytes === undefined || bytesPerSecond === undefined || cpuSeconds === undefined)
    throw new Error(`openssl speed printed no machine-readable SHA-256 result:\n${output}`)
  if (Number(bytes) !== preimageBytes) throw new Error(`openssl hashed ${bytes}-byte inputs, not the solver's ${String(preimageBytes)}`)
  return { hashesPerSecond: Number(bytesPerSecond) / preimageBytes, cpuSeconds: Number(cpuSeconds) }
}

export function shaExtensionsOf(version: string): boolean {
  const leafSeven = /OPENSSL_ia32cap=0x[0-9a-f]+:(0x[0-9a-f]+)/i.exec(version)?.[1]
  if (leafSeven === undefined) throw new Error(`openssl version -a printed no OPENSSL_ia32cap:\n${version}`)
  return (BigInt(leafSeven) & shaExtensionsBit) !== 0n
}

export function counterMeans(samples: readonly CounterSample[], { startedAt, endedAt }: Timed, intervalMs: number): number[] {
  const inside = samples.filter((sample) => sample.at - intervalMs >= startedAt && sample.at <= endedAt)
  const [first] = inside
  if (!first) throw new Error(`the counters recorded nothing from ${new Date(startedAt).toISOString()} to ${new Date(endedAt).toISOString()}`)
  return first.values.map((_, index) => mean(inside.map((sample) => sample.values[index] ?? Number.NaN)))
}

export function opensslNoise(cpuShare: number, siblingsBusyPercent: readonly number[], limits: OpensslLimits): string[] {
  return [
    ...(cpuShare < limits.leastCpuShare ? [`openssl got ${cpuShare.toFixed(3)} of its core, under ${String(limits.leastCpuShare)}`] : []),
    ...siblingsBusyPercent
      .filter((busy) => busy >= limits.siblingBusyPercentBelow)
      .map((busy) => `the core's other thread was ${busy.toFixed(1)}% busy, at or over ${String(limits.siblingBusyPercentBelow)}%`),
  ]
}

export function scriptSolveTimesMs(solves: readonly Solve[], hashesPerSecond: number): number[] {
  return solves.map(({ hashes }) => (hashes / hashesPerSecond) * 1000)
}

export function distributionOf(valuesMs: readonly number[]) {
  return { ...summarize(valuesMs), mean: mean(valuesMs) }
}

export function coreSecondsPer(joins: number, solveTimesMs: readonly number[]): number {
  return (joins * mean(solveTimesMs)) / 1000
}
