import { describe, expect, it } from 'vitest'
import {
  checksOf,
  coreSecondsPer,
  distributionOf,
  hashRateOf,
  opensslHashRateOf,
  opensslSpeedArgs,
  scriptSolveTimesMs,
  shaExtensionsOf,
  shaExtensionsOff,
  solvesOf,
} from '../src/e5/bench.ts'

const work = { difficulty: 18, subPuzzles: 8, preimageBytes: 37 }
const benchLine = (mode: string, rest: object) => JSON.stringify({ mode, ...work, ...rest })
const versionWith = (leafSeven: string) =>
  `OpenSSL 3.5.7 9 Jun 2026\nCPUINFO: OPENSSL_ia32cap=0xfffaf38bffcbffff:${leafSeven}:0x00400810bc18c410:0x0000000000000000:0x0000000000000000\n`
const speedOutput = (bytes: number, bytesPerSecond: number) => `+H:${String(bytes)}\r\n+F:25:sha256:${String(bytesPerSecond)}\r\n`

describe("the bench's answers", () => {
  it('reads each solve with its hash count and time, and the work it was asked for', () => {
    expect(solvesOf(benchLine('solve', { solves: [{ hashes: 2_100_000, ms: 1400 }] }))).toEqual({ ...work, solves: [{ hashes: 2_100_000, ms: 1400 }] })
  })

  it('times a check of a solution in microseconds, and hashes a second from a timed loop', () => {
    expect(checksOf(benchLine('verify', { checks: 100_000, ms: 1000 }))).toMatchObject({ checks: 100_000, perCheckUs: 10 })
    expect(hashRateOf(benchLine('hash', { hashes: 15_000_000, ms: 10_000 })).hashesPerSecond).toBe(1_500_000)
  })

  it('refuses an answer to another question than the one asked', () => {
    expect(() => solvesOf(benchLine('hash', { hashes: 1, ms: 1 }))).toThrow('pow-bench answered hash when asked to solve')
  })
})

describe("openssl's SHA-256 rate", () => {
  it('turns bytes a second into hashes a second of the preimage length, from the machine-readable lines', () => {
    expect(opensslHashRateOf(speedOutput(37, 278_225_949.87), 37)).toBeCloseTo(7_519_620.27, 1)
  })

  it("refuses a rate taken on another input length than the solver's preimage, or no rate at all", () => {
    expect(() => opensslHashRateOf(speedOutput(64, 1_000_000), 37)).toThrow("openssl hashed 64-byte inputs, not the solver's 37")
    expect(() => opensslHashRateOf('Doing sha256 ops for 30s on 37 size blocks\n', 37)).toThrow('no machine-readable SHA-256 result')
  })

  it('reads whether the SHA extensions are on from the leaf-7 word of OPENSSL_ia32cap, and turns them off by the same bit', () => {
    expect(shaExtensionsOf(versionWith('0x184027a4239c27a9'))).toBe(true)
    expect(shaExtensionsOf(versionWith('0x184027a4039c27a9'))).toBe(false)
    expect(() => shaExtensionsOf('OpenSSL 3.5.7\n')).toThrow('printed no OPENSSL_ia32cap')
    expect(shaExtensionsOff).toEqual({ OPENSSL_ia32cap: ':~0x20000000' })
  })

  it("pins openssl to one logical processor through its affinity mask, and asks for the solver's input length", () => {
    expect(opensslSpeedArgs(0, 30, 37)).toEqual([
      '/c',
      'start',
      '/b',
      '/wait',
      '/affinity',
      '1',
      'openssl',
      'speed',
      '-mr',
      '-evp',
      'sha256',
      '-bytes',
      '37',
      '-seconds',
      '30',
    ])
    expect(opensslSpeedArgs(15, 30, 37)[5]).toBe('8000')
  })
})

describe("a script's solve times", () => {
  it("are each challenge's own hash count at the script's rate, so the work comes from real solves and the speed from openssl", () => {
    expect(
      scriptSolveTimesMs(
        [
          { hashes: 2_000_000, ms: 1500 },
          { hashes: 3_000_000, ms: 2100 },
        ],
        10_000_000,
      ),
    ).toEqual([200, 300])
  })

  it('cost a thousand joins the mean solve time a thousand times over, in core-seconds', () => {
    expect(coreSecondsPer(1000, [200, 300])).toBe(250)
    expect(distributionOf([200, 300])).toMatchObject({ count: 2, p50: 200, max: 300, mean: 250 })
  })
})
