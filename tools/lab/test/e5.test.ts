import { readFileSync } from 'node:fs'
import { phoneSolveTimes, scriptSolveTimes } from '@szechuan/loadgen'
import { describe, expect, it } from 'vitest'
import {
  apiCheckInput,
  checksOf,
  coreSecondsPer,
  counterMeans,
  distributionOf,
  hashRateOf,
  opensslNoise,
  opensslSpeedLine,
  opensslSpeedOf,
  shaExtensionsOf,
  shaExtensionsOff,
  solvesOf,
  solveTimesMs,
} from '../src/e5/bench.ts'
import { listIn, numberIn, stringsIn } from '../src/json.ts'
import { mean } from '../src/statistics.ts'

const work = { difficulty: 18, subPuzzles: 8, preimageBytes: 37 }
const benchLine = (mode: string, rest: object) => JSON.stringify({ mode, ...work, ...rest })
const versionWith = (leafSeven: string) =>
  `OpenSSL 3.5.7 9 Jun 2026\nCPUINFO: OPENSSL_ia32cap=0xfffaf38bffcbffff:${leafSeven}:0x00400810bc18c410:0x0000000000000000:0x0000000000000000\n`
const speedOutput = (bytes: number, bytesPerSecond: number, cpuSeconds: number) =>
  `+DT:sha256:30:${String(bytes)}\r\n+R:200000000:sha256:${String(cpuSeconds)}\r\n+H:${String(bytes)}\r\n+F:25:sha256:${String(bytesPerSecond)}\r\n`
const limits = { leastCpuShare: 0.97, siblingBusyPercentBelow: 10 }

describe("the bench's answers", () => {
  it('reads each solve with its challenge, hash count, time and solution, and the work it was asked for', () => {
    const solve = { challenge: 'e5-0', hashes: 2_100_000, ms: 1400, solution: [1, 2, 3, 4, 5, 6, 7, 8] }

    expect(solvesOf(benchLine('solve', { solves: [solve] }))).toEqual({ ...work, solves: [solve] })
  })

  it('feeds the API check the first solves it was asked for, at the difficulty they were solved at, and reads the time each check took', () => {
    const solveOf = (index: number) => ({ challenge: `e5-${String(index)}`, hashes: 1, ms: 1, solution: [index] })

    expect(JSON.parse(apiCheckInput({ difficulty: 18, solves: [solveOf(0), solveOf(1), solveOf(2)] }, 2, 10_000))).toEqual({
      rounds: 10_000,
      solved: [
        { challenge: 'e5-0', difficulty: 18, solution: [0] },
        { challenge: 'e5-1', difficulty: 18, solution: [1] },
      ],
    })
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
    expect(() => counterMeans(samples, { startedAt: 4000, endedAt: 5000 }, 1000)).toThrow('a sampler recorded nothing')
  })
})

const e5: unknown = JSON.parse(readFileSync(new URL('../../../bench/results/e5/2026-11-19/e5-1.json', import.meta.url), 'utf8'))
const samplesAt = (solves: readonly { hashes: number }[], hashesPerSecond: number) =>
  solveTimesMs(solves, hashesPerSecond).map((ms) => Math.round(ms * 10) / 10)

describe("a script's solve times", () => {
  it("are each challenge's own hash count at the script's rate, so the work comes from real solves and the speed from openssl", () => {
    expect(solveTimesMs([{ hashes: 2_000_000 }, { hashes: 3_000_000 }], 10_000_000)).toEqual([200, 300])
  })

  it("that the generator draws from are the committed E5 run's, each challenge's hashes at its P-core rate to 0.1 ms", () => {
    const rate = numberIn(e5, 'opensslHashesPerSecond', 'pCore', 'hashesPerSecond')
    const solves = listIn(e5, 'solves', 'challenges').map((solve) => ({ hashes: numberIn(solve, 'hashes') }))
    const samplesMs = samplesAt(solves, rate)

    expect(scriptSolveTimes).toMatchObject({ samplesMs })
  })

  it('cost a thousand joins the mean solve time a thousand times over, in core-seconds', () => {
    expect(coreSecondsPer(1000, [200, 300])).toBe(250)
    expect(distributionOf([200, 300])).toMatchObject({ count: 2, p50: 200, max: 300, mean: 250 })
  })
})

describe("a phone's solve times", () => {
  it("that the generator draws for humans are the phone's pass scaled to the E5 run's difficulty, each solve's hashes at the pass's own rate, to 0.1 ms", () => {
    const phone: unknown = JSON.parse(readFileSync(new URL('../../../bench/results/e5/2026-11-30/phone-1.json', import.meta.url), 'utf8'))
    const [, run = '', header, ...rows] = stringsIn(phone, 'passes', '?bits=14&n=100')
    const [, bits, subPuzzles] = /^run: (\d+) bits, (\d+) sub-puzzles a challenge, 100 of 100 solved, complete$/.exec(run) ?? []
    const solves = rows.map((row) => {
      const [ms = Number.NaN, hashes = Number.NaN] = row.split(',').map(Number)
      return { ms, hashes }
    })
    const hashesPerSecond = (mean(solves.map(({ hashes }) => hashes)) * 1000) / mean(solves.map(({ ms }) => ms))
    const scale = 2 ** (numberIn(e5, 'work', 'difficulty') - Number(bits))
    const samplesMs = samplesAt(
      solves.map(({ hashes }) => ({ hashes: hashes * scale })),
      hashesPerSecond,
    )

    expect([Number(subPuzzles), header]).toEqual([numberIn(e5, 'work', 'subPuzzles'), 'ms,hashes'])
    expect(phoneSolveTimes).toMatchObject({ samplesMs })
  })
})
