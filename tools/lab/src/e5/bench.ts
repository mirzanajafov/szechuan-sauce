import { summarize } from '@szechuan/loadgen'
import { listIn, numberIn, stringIn } from '../json.ts'
import { mean } from '../statistics.ts'

export interface Work {
  difficulty: number
  subPuzzles: number
  preimageBytes: number
}

export interface Solve {
  hashes: number
  ms: number
}

const shaExtensionsBit = 1n << 29n

export const shaExtensionsOff = { OPENSSL_ia32cap: `:~0x${shaExtensionsBit.toString(16)}` }

function benchOutput(output: string, mode: 'solve' | 'verify' | 'hash'): unknown {
  const value: unknown = JSON.parse(output)
  const answered = stringIn(value, 'mode')
  if (answered !== mode) throw new Error(`pow-bench answered ${answered} when asked to ${mode}`)
  return value
}

function workOf(value: unknown): Work {
  return { difficulty: numberIn(value, 'difficulty'), subPuzzles: numberIn(value, 'subPuzzles'), preimageBytes: numberIn(value, 'preimageBytes') }
}

export function solvesOf(output: string): Work & { solves: Solve[] } {
  const value = benchOutput(output, 'solve')
  return { ...workOf(value), solves: listIn(value, 'solves').map((solve) => ({ hashes: numberIn(solve, 'hashes'), ms: numberIn(solve, 'ms') })) }
}

export function checksOf(output: string): Work & { checks: number; ms: number; perCheckUs: number } {
  const value = benchOutput(output, 'verify')
  const checks = numberIn(value, 'checks')
  const ms = numberIn(value, 'ms')
  return { ...workOf(value), checks, ms, perCheckUs: (ms * 1000) / checks }
}

export function hashRateOf(output: string): Work & { hashes: number; ms: number; hashesPerSecond: number } {
  const value = benchOutput(output, 'hash')
  const hashes = numberIn(value, 'hashes')
  const ms = numberIn(value, 'ms')
  return { ...workOf(value), hashes, ms, hashesPerSecond: (hashes * 1000) / ms }
}

export function opensslSpeedArgs(processor: number, seconds: number, preimageBytes: number): string[] {
  const affinity = (1n << BigInt(processor)).toString(16)
  return [
    '/c',
    'start',
    '/b',
    '/wait',
    '/affinity',
    affinity,
    'openssl',
    'speed',
    '-mr',
    '-evp',
    'sha256',
    '-bytes',
    String(preimageBytes),
    '-seconds',
    String(seconds),
  ]
}

export function opensslHashRateOf(output: string, preimageBytes: number): number {
  const bytes = /^\+H:(\d+)\s*$/m.exec(output)?.[1]
  const bytesPerSecond = /^\+F:\d+:sha256:([\d.]+)\s*$/m.exec(output)?.[1]
  if (bytes === undefined || bytesPerSecond === undefined) throw new Error(`openssl speed printed no machine-readable SHA-256 result:\n${output}`)
  if (Number(bytes) !== preimageBytes) throw new Error(`openssl hashed ${bytes}-byte inputs, not the solver's ${String(preimageBytes)}`)
  return Number(bytesPerSecond) / preimageBytes
}

export function shaExtensionsOf(version: string): boolean {
  const leafSeven = /OPENSSL_ia32cap=0x[0-9a-f]+:(0x[0-9a-f]+)/i.exec(version)?.[1]
  if (leafSeven === undefined) throw new Error(`openssl version -a printed no OPENSSL_ia32cap:\n${version}`)
  return (BigInt(leafSeven) & shaExtensionsBit) !== 0n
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
