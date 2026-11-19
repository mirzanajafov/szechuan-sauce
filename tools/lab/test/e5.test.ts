import { describe, expect, it } from 'vitest'
import {
  checksOf,
  coreSecondsPer,
  counterMeans,
  distributionOf,
  hashRateOf,
  opensslNoise,
  opensslSpeedLine,
  opensslSpeedOf,
  scriptSolveTimesMs,
  shaExtensionsOf,
  shaExtensionsOff,
  solutionsOf,
  solvesOf,
} from '../src/e5/bench.ts'

const work = { difficulty: 18, subPuzzles: 8, preimageBytes: 37 }
const benchLine = (mode: string, rest: object) => JSON.stringify({ mode, ...work, ...rest })
const versionWith = (leafSeven: string) =>
  `OpenSSL 3.5.7 9 Jun 2026\nCPUINFO: OPENSSL_ia32cap=0xfffaf38bffcbffff:${leafSeven}:0x00400810bc18c410:0x0000000000000000:0x0000000000000000\n`
const speedOutput = (bytes: number, bytesPerSecond: number, cpuSeconds: number) =>
  `+DT:sha256:30:${String(bytes)}\r\n+R:200000000:sha256:${String(cpuSeconds)}\r\n+H:${String(bytes)}\r\n+F:25:sha256:${String(bytesPerSecond)}\r\n`
const limits = { leastCpuShare: 0.97, siblingBusyPercentBelow: 10 }

describe("the bench's answers", () => {
  it('reads each solve with its hash count and time, and the work it was asked for', () => {
    expect(solvesOf(benchLine('solve', { solves: [{ hashes: 2_100_000, ms: 1400 }] }))).toEqual({ ...work, solves: [{ hashes: 2_100_000, ms: 1400 }] })
  })

  it('reads the solutions the API check is fed, and the time the API took for each check', () => {
    expect(solutionsOf(benchLine('solutions', { solved: [{ challenge: 'e5-0', difficulty: 18, solution: [1, 2, 3, 4, 5, 6, 7, 8] }] }))).toEqual([
      { challenge: 'e5-0', difficulty: 18, solution: [1, 2, 3, 4, 5, 6, 7, 8] },
    ])
    expect(checksOf(JSON.stringify({ mode: 'check', checks: 100_000, ms: 1000 }))).toEqual({ checks: 100_000, ms: 1000, perCheckUs: 10 })
  })

  it('adds up the workers hashing at once, each at its own rate over its own window, and says how far apart they started and how long all ran', () => {
    const rate = hashRateOf(
      benchLine('hash', {
        workers: [
          { hashes: 10_000_000, startedAt: 1000, endedAt: 11_000 },
          { hashes: 8_000_000, startedAt: 1004, endedAt: 11_004 },
        ],
      }),
    )
    expect(rate.workers.map((worker) => worker.hashesPerSecond)).toEqual([1_000_000, 800_000])
    expect(rate).toMatchObject({ hashesPerSecond: 1_800_000, startSpreadMs: 4, allRunningMs: 9996 })
  })

  it('refuses an answer to another question than the one asked', () => {
    expect(() => solvesOf(benchLine('hash', { workers: [] }))).toThrow('the bench answered hash when asked to solve')
  })
})

describe("openssl's SHA-256 rate", () => {
  it('turns bytes a second into hashes a second of the preimage length, and reads the CPU time openssl got', () => {
    const speed = opensslSpeedOf(speedOutput(37, 278_225_949.87, 29.546875), 37)
    expect(speed.hashesPerSecond).toBeCloseTo(7_519_620.27, 1)
    expect(speed.cpuSeconds).toBe(29.546875)
  })

  it("refuses a rate taken on another input length than the solver's preimage, or no rate at all", () => {
    expect(() => opensslSpeedOf(speedOutput(64, 1_000_000, 30), 37)).toThrow("openssl hashed 64-byte inputs, not the solver's 37")
    expect(() => opensslSpeedOf('Doing sha256 ops for 30s on 37 size blocks\n', 37)).toThrow('no machine-readable SHA-256 result')
  })

  it('reads whether the SHA extensions are on from the leaf-7 word of OPENSSL_ia32cap, and turns them off by the same bit', () => {
    expect(shaExtensionsOf(versionWith('0x184027a4239c27a9'))).toBe(true)
    expect(shaExtensionsOf(versionWith('0x184027a4039c27a9'))).toBe(false)
    expect(() => shaExtensionsOf('OpenSSL 3.5.7\n')).toThrow('printed no OPENSSL_ia32cap')
    expect(shaExtensionsOff).toEqual({ OPENSSL_ia32cap: ':~0x20000000' })
  })

  it('starts that exact openssl on one logical processor, behind an empty title so start never reads the quoted path as one, with stderr kept', () => {
    expect(opensslSpeedLine('C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe', 0, 30, 37)).toBe(
      '/c start "" /b /wait /affinity 1 "C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe" speed -mr -evp sha256 -bytes 37 -seconds 30 2>&1',
    )
    expect(opensslSpeedLine('openssl.exe', 15, 30, 37)).toContain('/affinity 8000 ')
  })

  it('is noise when openssl got less than 0.97 of its core, or when the core it ran on had its other thread busy', () => {
    expect(opensslNoise(0.99, [2], limits)).toEqual([])
    expect(opensslNoise(0.6, [], limits)).toEqual(['openssl got 0.600 of its core, under 0.97'])
    expect(opensslNoise(0.99, [14.5], limits)).toEqual(["the core's other thread was 14.5% busy, at or over 10%"])
  })
})

describe('the counters read beside openssl', () => {
  it('average each counter over the samples inside the step, not the ones before or after it', () => {
    const samples = [
      { at: 1000, values: [50, 9, 1] },
      { at: 2000, values: [100, 2, 0] },
      { at: 3000, values: [98, 4, 2] },
      { at: 9000, values: [10, 0, 0] },
    ]
    expect(counterMeans(samples, { startedAt: 1000, endedAt: 3000 }, 1000)).toEqual([99, 3, 1])
    expect(() => counterMeans(samples, { startedAt: 4000, endedAt: 5000 }, 1000)).toThrow('the counters recorded nothing')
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
