import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { describe, expect, it } from 'vitest'
import {
  activitySamplerCommand,
  childSampler,
  clockRecord,
  healthProbeCommand,
  parseActivityRow,
  parseAofRecord,
  parseClockReading,
  parseCounters,
  parseHealthSample,
  parseServerSnapshot,
  parseSlotSampleLine,
  parseVmReading,
  vmSamplerCommand,
  vmSamples,
  wallClockOnce,
  windowsSampleOf,
} from '../src/samplers.ts'
import { labVmSampler } from '../src/system.ts'
import { aClockReading } from './builders.ts'

const aReading = (at: number, uptimeSeconds: number, othersUsec: number, othersIoBytes = 0, labUsec: Record<string, number> = {}) => ({
  at,
  uptimeSeconds,
  othersUsec,
  othersIoBytes,
  cpuSome: 0.5,
  ioSome: 1.5,
  labUsec,
})

function aChildSampler(script: string) {
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] })
  const closed = once(child, 'close')
  const sampler = childSampler(
    'test',
    1,
    child,
    (line, at) => (line === 'tick' ? { at } : undefined),
    async () => {
      child.kill()
      await closed
    },
  )
  return { sampler, closed }
}

describe('a sampler', () => {
  it('reports no failure when it was stopped', async () => {
    const { sampler } = aChildSampler("setInterval(() => console.log('tick'), 10)")

    await sampler.stop()

    expect(sampler.failure()).toBeUndefined()
  })

  it('reports a failure when its process exits on its own', async () => {
    const { sampler, closed } = aChildSampler('process.exit(3)')

    await closed

    expect(sampler.failure()?.message).toBe('the process exited with 3')
  })
})

describe('the Windows sampler', () => {
  it('takes the clock and the share of the machine used outside the VM from a typeperf line', () => {
    const sample = parseCounters('"10/29/2026 18:05:04.667","92.5","25.0","200.0"', 1000, 3)

    expect(sample && windowsSampleOf(sample, 16)).toEqual({ at: 1000, processorPerformance: 92.5, outsideVmPercent: 12.5 })
  })

  it('skips the header and lines with a value missing or one typeperf could not read', () => {
    expect(parseCounters('"(PDH-CSV 4.0)","\\\\HOST\\Processor Information(_Total)\\% Processor Performance","a","b"', 0, 3)).toBeUndefined()
    expect(parseCounters('"10/29/2026 18:05:04.667"," ","25.0","200.0"', 0, 3)).toBeUndefined()
    expect(parseCounters('"10/29/2026 18:05:04.667","-1","25.0","200.0"', 0, 3)).toBeUndefined()
  })

  it('reads any number of chosen counters from a typeperf line, and skips a line whose count or values are off', () => {
    expect(parseCounters('"11/19/2026 12:00:01.000","98.4","3.1","0.2","1.5"', 1000, 4)).toEqual({ at: 1000, values: [98.4, 3.1, 0.2, 1.5] })
    expect(parseCounters('"11/19/2026 12:00:01.000","98.4","3.1","0.2"', 1000, 4)).toBeUndefined()
    expect(parseCounters('"11/19/2026 12:00:01.000","98.4"," ","0.2","1.5"', 1000, 4)).toBeUndefined()
  })

  it('refuses a value written with a decimal comma instead of reading only its whole part', () => {
    expect(parseCounters('"29.10.2026 18:05:04.667","92,5","25,0","200,0"', 0, 3)).toBeUndefined()
  })
})

describe('the sampler of the cgroups outside the lab', () => {
  it('reads one line of the VM script', () => {
    expect(parseVmReading('12.34 400 2000 0.50 1.50 ', 7)).toEqual(aReading(7, 12.34, 400, 2000))
    expect(parseVmReading('12.34 400 2000', 7)).toBeUndefined()
  })

  it("counts as others what the cgroups other than the lab's used between two readings", () => {
    const readings = [aReading(0, 100, 6_000_000, 0), aReading(5000, 105, 6_500_000, 5_000_000)]

    expect(vmSamples(readings)).toEqual([{ at: 5000, othersCores: 0.1, othersIoMBps: 1, cpuSome: 0.5, ioSome: 1.5, labCores: {} }])
  })

  it("reads each lab container's own CPU after the five values, by the name of its cgroup, and refuses a line it can't read whole", () => {
    expect(parseVmReading('12.34 400 2000 0.50 1.50 szechuan-lab-postgres=1500000 szechuan-lab-api-1=900 ', 7)).toEqual(
      aReading(7, 12.34, 400, 2000, { 'szechuan-lab-postgres': 1_500_000, 'szechuan-lab-api-1': 900 }),
    )
    expect(parseVmReading('12.34 400 2000 0.50 1.50 szechuan-lab-postgres=', 7)).toBeUndefined()
    expect(parseVmReading('12.34 400 2000 0.50 1.50 1500000', 7)).toBeUndefined()
  })

  it('counts the cores each lab container used between two readings, and leaves out one that started or restarted in between', () => {
    const readings = [
      aReading(0, 100, 0, 0, { 'szechuan-lab-postgres': 1_000_000, 'szechuan-lab-api-1': 9_000_000 }),
      aReading(5000, 105, 0, 0, { 'szechuan-lab-postgres': 6_000_000, 'szechuan-lab-redis': 200_000, 'szechuan-lab-api-1': 400_000 }),
    ]

    expect(vmSamples(readings)[0]?.labCores).toEqual({ 'szechuan-lab-postgres': 1 })
  })

  it("reads only the lab's cgroups that have a live container in them, so one left from an earlier run is never read", () => {
    const script = vmSamplerCommand(labVmSampler, 5).at(-1) ?? ''

    expect(script).toContain(`for d in /cg/szechuan-lab/*/; do grep -qx 'populated 1' "$d/cgroup.events" 2> /dev/null || continue;`)
  })

  it("times each interval by the VM's own clock, so readings that reach the host together still give their real rate", () => {
    const readings = [aReading(5000, 100, 6_000_000), aReading(5000, 105, 6_500_000)]

    expect(vmSamples(readings)[0]?.othersCores).toBeCloseTo(0.1)
  })
})

describe("the sampler of Postgres's backends", () => {
  const container = {
    name: 'activity',
    label: 'lab',
    image: 'postgres',
    cgroup: '/lab',
    network: 'lab-net',
    postgres: 'lab-postgres',
    user: 'u',
    password: 'p',
    maintenance: 'lab',
  }

  it("keeps one connection to the maintenance database, so the run's own backends don't count it, passes psql's errors to its parser and asks every 100 ms how every backend of the run's database and every other process waits", () => {
    const command = activitySamplerCommand(container, 'szechuan_run_1', '12-15')
    const [shell, flag, loop, name, query, host, user, maintenance, database] = command.slice(command.indexOf('postgres') + 1)

    expect(command.slice(command.indexOf('--network'), command.indexOf('postgres'))).toEqual([
      '--network',
      'lab-net',
      '--cpuset-cpus',
      '12-15',
      '-e',
      'PGPASSWORD=p',
    ])
    expect([shell, flag, name, host, user, maintenance, database]).toEqual(['sh', '-c', 'sh', 'lab-postgres', 'u', 'lab', 'szechuan_run_1'])
    expect(loop).toBe(`while :; do printf '%s\\n' "$1" | psql -h "$2" -U "$3" -d "$4" -v db="$5" -qAtX -F '|' 2>&1; sleep 0.05; done`)
    expect(query?.startsWith('WITH c AS (SELECT clock_timestamp() AS now) SELECT')).toBe(true)
    expect(query).toMatch(/FROM pg_stat_activity, c WHERE pid <> pg_backend_pid\(\) AND \(backend_type <> 'client backend' OR datname = :'db'\)/)
    expect(query).toMatch(/CASE WHEN backend_type = 'autovacuum worker' THEN/)
    expect(query?.endsWith('\\watch 0.1')).toBe(true)
  })

  it("reads a row of counts by backend type, state and wait, timed by the host when it arrived and by Postgres's clock apart, with an autovacuum worker's work, pipes in its query included", () => {
    expect(parseActivityRow('1796403179247|12|35|client backend|active|Lock|transactionid|', 1_796_403_179_250)).toEqual({
      at: 1_796_403_179_250,
      postgresAt: 1_796_403_179_247,
      backends: 12,
      oldestTransactionMs: 35,
      backendType: 'client backend',
      state: 'active',
      waitType: 'Lock',
      wait: 'transactionid',
      work: '',
    })
    expect(parseActivityRow('1796403179247|1|900|autovacuum worker|active|||szechuan_run_1 autovacuum: ANALYZE public.a|b', 0)?.work).toBe(
      'szechuan_run_1 autovacuum: ANALYZE public.a|b',
    )
  })

  it("skips what isn't a row, such as a title or a short line", () => {
    for (const line of [
      '',
      'Sat 05 Dec 2026 17:00:00 (every 0.1s)',
      '1796403179247|x|35|client backend|active|Lock|transactionid|',
      '1796403179247|12|35|client backend',
    ])
      expect(parseActivityRow(line, 0)).toBeUndefined()
  })
})

describe('the server snapshot', () => {
  it('adds up the CPU of every container that is not the lab, skips one that is stopping, and keeps the load and pressure', () => {
    const output = [
      '8.84 8.50 8.91 10/453 20',
      '61.20',
      '3.10',
      'portalgun-web-1 70.5%',
      'matchium-api-1 30.0%',
      'poof-web --',
      'szechuan-lab-postgres 95.0%',
      '',
    ].join('\n')

    expect(parseServerSnapshot(output, 9, (name) => name.startsWith('szechuan-lab'))).toEqual({
      at: 9,
      loadAverage: 8.84,
      cpuSome: 61.2,
      ioSome: 3.1,
      othersCores: 1.005,
    })
  })
})

describe('the slot sampler', () => {
  it('reads a line of redis-cli --json into a sample and skips any other line, which leaves a gap for the checker to judge', () => {
    expect(parseSlotSampleLine('["1793636097","290500",["1","3"],["2","1793636097100"]]')).toEqual({
      at: 1793636097290,
      free: new Set([1, 3]),
      pending: new Map([[2, 1793636097100]]),
    })
    expect(parseSlotSampleLine('"ERR Error running script"')).toBeUndefined()
    expect(parseSlotSampleLine('["1793636097"')).toBeUndefined()
  })
})

describe('the clock sampler', () => {
  it("reads the VM's wall clock in microseconds, its offset from the monotonic clock and how long the read took", () => {
    expect(parseClockReading('1793920654138424 -242000 180')).toEqual({ at: 1793920654138.424, offsetNs: -242000, readNs: 180 })
    expect(parseClockReading('1793920654138424 -242000')).toBeUndefined()
    expect(parseClockReading('Traceback (most recent call last):')).toBeUndefined()
  })

  it("records a run's readings and its longest gap within the run's window, every step the sampler saw, and how the sampler ended", () => {
    const readings = [
      aClockReading(-200, 0),
      aClockReading(-100, -900_000),
      aClockReading(5, -900_000),
      aClockReading(10, -900_000),
      aClockReading(240, -1_400_000),
    ]

    expect(clockRecord(readings, 0, { at: 300 }, 'stopped')).toEqual({
      readingCount: 3,
      longestGapMs: 230,
      gapUnknown: null,
      steps: [
        { from: -200, to: -100, byUs: -900, thresholdUs: 10.2 },
        { from: 10, to: 240, byUs: -500, thresholdUs: 10.2 },
      ],
      sampler: 'stopped',
    })
  })

  it('shows a sampler that died 3 s into the run as a gap of the rest of it, and one that never read as a gap of all of it', () => {
    const died = 'failed: the process exited with 1'

    expect(clockRecord([aClockReading(3000, 0)], 0, { at: 140_000 }, died)).toEqual({
      readingCount: 1,
      longestGapMs: 137_000,
      gapUnknown: null,
      steps: [],
      sampler: died,
    })
    expect(clockRecord([], 0, { at: 140_000 }, died)).toEqual({ readingCount: 0, longestGapMs: 140_000, gapUnknown: null, steps: [], sampler: died })
  })

  it('records no gap, and says why, for a run that ended before or as its window opened', () => {
    const neverOpened = { readingCount: 0, longestGapMs: null, gapUnknown: 'the run ended before its window opened', steps: [], sampler: 'stopped' }

    expect(clockRecord([aClockReading(-50, 0)], 0, { at: -20 }, 'stopped')).toEqual(neverOpened)
    expect(clockRecord([aClockReading(-50, 0)], 0, { at: 0 }, 'stopped')).toEqual(neverOpened)
  })

  it("keeps the gap it knows, to the last reading, when the window's end couldn't be read, and says so", () => {
    const readings = [aClockReading(-100, 0), aClockReading(5, 0), aClockReading(15, -300_000)]

    expect(clockRecord(readings, 0, { unread: 'the database did not answer' }, 'stopped')).toEqual({
      readingCount: 2,
      longestGapMs: 10,
      gapUnknown: 'the database did not answer, so the gap only runs to the last reading',
      steps: [{ from: 5, to: 15, byUs: -300, thresholdUs: 10.2 }],
      sampler: 'stopped',
    })
  })
})

describe("a run's wall clock record", () => {
  function aClockSampler(events: string[]) {
    const readings = [aClockReading(5, 0), aClockReading(15, 0)]
    return {
      readings,
      stop: () => {
        events.push('stop')
        readings.push(aClockReading(400, -2_000_000))
        return Promise.resolve()
      },
      failure: () => undefined,
    }
  }

  const later = <T>(value: T) =>
    new Promise<T>((resolve) => {
      setTimeout(() => {
        resolve(value)
      }, 5)
    })

  it('reads the end of the window before it starts to stop the sampler, so the stop adds no gap', async () => {
    const events: string[] = []
    const record = wallClockOnce(aClockSampler(events), 0)

    await record(async () => {
      const end = await later(20)
      events.push('end')
      return end
    })

    expect(events).toEqual(['end', 'stop'])
  })

  it('is taken once, so a later failure in the run cannot take it again with another end', async () => {
    const events: string[] = []
    const record = wallClockOnce(aClockSampler(events), 0)

    const first = await record(() => later(20))
    const second = await record(() => later(900))

    expect(second).toBe(first)
    expect(first.longestGapMs).toBe(10)
    expect(events).toEqual(['stop'])
  })

  it("keeps the readings it had when the VM's clock couldn't be read, so readings taken while stopping don't count", async () => {
    const record = await wallClockOnce(aClockSampler([]), 0)(() => Promise.reject(new Error('connection refused')))

    expect(record).toEqual({
      readingCount: 2,
      longestGapMs: 10,
      gapUnknown: "the VM's clock could not be read: Error: connection refused, so the gap only runs to the last reading",
      steps: [],
      sampler: 'stopped',
    })
  })
})

describe("the AOF sidecar's records", () => {
  it("read the incremental file's size and the time of its last write to the microsecond, and skip the lines of a missing file", () => {
    const record = parseAofRecord('6515 2026-11-08 02:47:25.835777046 +0000', 1_000)

    expect(record?.at).toBe(1_000)
    expect(record?.size).toBe(6515)
    expect(record?.modifiedAt).toBeCloseTo(Date.UTC(2026, 10, 8, 2, 47, 25) + 835.777046, 3)
    expect(parseAofRecord('missing', 1_000)).toBeUndefined()
  })
})

describe('the health probe', () => {
  it("reads each poll's target, send time, answer time and outcome, and skips a line it can't read", () => {
    expect(parseHealthSample('{"target":"szechuan-lab-api-1","sentAt":1000,"receivedAt":1004,"ok":true,"error":null}')).toEqual({
      target: 'szechuan-lab-api-1',
      sentAt: 1000,
      at: 1004,
      ok: true,
      status: null,
      error: null,
    })
    expect(parseHealthSample('{"target":"szechuan-lab-api-1","sentAt":1000,"receivedAt":1003,"ok":false,"status":503,"error":null}')).toMatchObject({
      ok: false,
      status: 503,
    })
    expect(parseHealthSample('{"target":"szechuan-lab-api-1","sentAt":1000,"receivedAt":1250,"ok":false,"error":"TimeoutError"}')).toMatchObject({
      ok: false,
      error: 'TimeoutError',
    })
    expect(parseHealthSample('{"target":"szechuan-lab-api-1","receivedAt":1004,"ok":true}')).toBeUndefined()
    expect(parseHealthSample('node: warning')).toBeUndefined()
  })

  it("runs as one process on the lab network and the clients' cpuset, polling every target by address from outside the containers it watches", () => {
    const targets = [{ name: 'szechuan-lab-api-1', url: 'http://10.77.0.21:3150/health' }]
    const command = healthProbeCommand({ name: 'probe', label: 'lab', image: 'api', cgroup: '/lab', network: 'lab-net' }, '12-15', targets)
    expect(command.slice(0, 2)).toEqual(['run', '--rm'])
    expect(command).toEqual(expect.arrayContaining(['--network', 'lab-net', '--cpuset-cpus', '12-15', 'api', 'node', '-e']))
    expect(command.at(-1)).toBe(JSON.stringify(targets))
    expect(command.at(-2)).toContain('AbortSignal.timeout(2000)')
    expect(command.at(-2)).toContain('setInterval(() => ask(target), 50)')
  })
})
