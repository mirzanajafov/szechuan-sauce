import { type Client, createDatabase, databaseUrl, dropTestDatabase, testAdminUrl as admin, testDatabaseName, withClient } from '@szechuan/db'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { describe, expect, it, onTestFinished } from 'vitest'
import { now } from '@szechuan/loadgen'
import type { Engine, Executed } from '../src/engine.ts'
import type { AofRecord, AofSampler, HealthProbe, HealthSample } from '../src/samplers.ts'
import { faultProblems, inject } from '../src/faults.ts'
import { vmClock } from '../src/injection.ts'
import { type Downtime, injectKill, lockHolder, servedAgain, takeoverPollMs } from '../src/kills.ts'
import { latencyToxics, type Link } from '../src/toxiproxy.ts'
import { aDowntime } from './builders.ts'

async function aDatabase(): Promise<{ name: string; as: (applicationName: string) => string }> {
  const name = testDatabaseName('szechuan_test')
  await createDatabase(admin, name)
  onTestFinished(() => dropTestDatabase(admin, name))
  return { name, as: (applicationName) => `${databaseUrl(admin, name)}?application_name=${encodeURIComponent(applicationName)}` }
}

interface RecordingEngineOptions {
  unlabelled?: string
  restartedByDocker?: string
  restartedAfterItsCheck?: string
  failsToRead?: string
  refusesToStart?: string
  refusesToRestart?: string
  onKill?: (name: string) => Promise<unknown>
  timeOf?: () => Promise<number>
  answer?: (command: readonly string[], calls: readonly string[]) => Executed
  redisLog?: string
}

function aRecordingEngine({
  unlabelled,
  restartedByDocker,
  restartedAfterItsCheck,
  failsToRead,
  refusesToStart,
  refusesToRestart,
  onKill,
  timeOf,
  answer = () => ({ exitCode: 0, output: '' }),
  redisLog = '',
}: RecordingEngineOptions = {}): Engine & {
  calls: string[]
  calledAt: number[]
  answers: { call: string; at: number }[]
  restartCountOf: (name: string) => number
  startCalledAt: Map<string, number>
} {
  const answers: { call: string; at: number }[] = []
  const restarts = new Map(restartedByDocker === undefined ? [] : [[restartedByDocker, 1]])
  const calls: string[] = []
  const calledAt: number[] = []
  const called = (call: string) => {
    calls.push(call)
    calledAt.push(now())
  }
  const startCalledAt = new Map<string, number>()
  let counted = 0
  const reported = timeOf ?? (() => Promise.resolve((counted += 1000)))
  return {
    calls,
    calledAt,
    answers,
    restartCountOf: (name) => restarts.get(name) ?? 0,
    startCalledAt,
    inspect: async (name) => {
      called(`inspect ${name}`)
      const afterItsKill = calls.includes(`kill ${name}`) && !calls.includes(`start ${name}`)
      if (name === failsToRead && afterItsKill) throw new Error(`Docker did not answer for ${name}`)
      const at = await reported()
      const restartCount = restarts.get(name) ?? 0
      if (name === restartedAfterItsCheck && calls.filter((call) => call === `inspect ${name}`).length === 1) restarts.set(name, 1)
      answers.push({ call: `inspect ${name}`, at: now() })
      return {
        labels: name === unlabelled ? [] : ['szechuan-lab', 'szechuan-lab.system'],
        restartCount,
        startedAt: at,
        finishedAt: at,
        addresses: ['172.30.0.2'],
      }
    },
    kill: async (name) => {
      called(`kill ${name}`)
      await onKill?.(name)
    },
    start: (name) => {
      called(`start ${name}`)
      startCalledAt.set(name, now())
      restarts.set(name, 0)
      return name === refusesToStart ? Promise.reject(new Error(`Docker refused to start ${name}`)) : Promise.resolve()
    },
    stop: (name) => {
      called(`stop ${name}`)
      return Promise.resolve()
    },
    restart: (name) => {
      called(`restart ${name}`)
      return name === refusesToRestart ? Promise.reject(new Error(`Docker did not answer the restart of ${name}`)) : Promise.resolve()
    },
    exec: (name, command) => {
      called(`exec ${name} ${command.join(' ')}`)
      return Promise.resolve(answer(command, calls))
    },
    logsSince: (name) => {
      called(`logs ${name}`)
      return Promise.resolve(redisLog)
    },
  }
}

async function databaseClock(db: Client): Promise<number> {
  const {
    rows: [read],
  } = await db.query<{ at: number }>('SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS at')
  if (!read) throw new Error('reading the database clock returned no row')
  return read.at
}

function terminatingKeeper(db: Client, dropId: number): (name: string) => Promise<unknown> {
  return (name) => db.query('SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE application_name = $1', [`queue ${String(dropId)} ${name}`])
}

const aDropLongStarted = (database = 'szechuan_none') => ({ database, id: 7, startsAt: Date.now() - 60_000 })
const longAfter = Date.now() + 86_400_000
const answered = (target: string, sentAt: number, at: number, rest: Partial<HealthSample> = {}): HealthSample => ({
  target,
  sentAt,
  at,
  ok: true,
  status: 200,
  error: null,
  ...rest,
})
const watchedAll = ['szechuan-lab-api-1', 'szechuan-lab-api-2', 'szechuan-lab-worker-1', 'szechuan-lab-worker-2']
const servedEverywhere = watchedAll.map((target) => answered(target, longAfter, longAfter + 7))

function aHealthProbe(samples: HealthSample[] = servedEverywhere, failure?: string): HealthProbe & { stopped: () => boolean } {
  let stopped = false
  return {
    samples,
    failure: () => failure,
    stop: () => {
      stopped = true
      return Promise.resolve()
    },
    stopped: () => stopped,
  }
}

function probedBy(probe: HealthProbe, watched: readonly string[] = watchedAll) {
  return { watched, startHealth: () => probe, health: () => probe }
}

function aRecordingLink({ refusesToSlow = false } = {}): Link & { calls: string[] } {
  const calls: string[] = []
  return {
    url: admin,
    calls,
    slow: () => {
      calls.push('slow')
      return refusesToSlow ? Promise.reject(new Error('Toxiproxy refused the toxics')) : Promise.resolve()
    },
    restore: () => {
      calls.push('restore')
      return Promise.resolve()
    },
    toxics: () => Promise.resolve(calls.at(-1) === 'slow' ? [...latencyToxics] : []),
  }
}

describe('injecting a fault', () => {
  it("kills worker 1 and then worker 2 under a counter approach, starts each again, and logs Docker's times for them", async () => {
    const engine = aRecordingEngine()

    const log = await inject(admin, aDropLongStarted(), { fault: 'worker-killed', engine, ...probedBy(aHealthProbe()) }, 'update')

    expect(engine.calls).toEqual([
      'inspect szechuan-lab-worker-1',
      'kill szechuan-lab-worker-1',
      'inspect szechuan-lab-worker-1',
      'start szechuan-lab-worker-1',
      'inspect szechuan-lab-worker-1',
      'inspect szechuan-lab-worker-2',
      'kill szechuan-lab-worker-2',
      'inspect szechuan-lab-worker-2',
      'start szechuan-lab-worker-2',
      'inspect szechuan-lab-worker-2',
    ])
    expect(log).toMatchObject({
      fault: 'worker-killed',
      failure: null,
      downtimes: [
        { container: 'szechuan-lab-worker-1', killedAt: 2000, startedAt: 3000, keeper: null },
        { container: 'szechuan-lab-worker-2', killedAt: 5000, startedAt: 6000, keeper: null },
      ],
    })
    expect(log.clockOffsetMs).toEqual(expect.any(Number))
  })

  it("starts a killed container again on time when reading the kill's time fails, keeps the kill and the start in the log, and logs the failure rather than throwing", async () => {
    const engine = aRecordingEngine({ failsToRead: 'szechuan-lab-api-1' })
    const startsAt = (await withClient(admin, databaseClock)) - 4500

    const log = await inject(admin, { database: 'szechuan_none', id: 7, startsAt }, { fault: 'api-killed', engine, ...probedBy(aHealthProbe()) }, 'update')

    expect(engine.calls).toEqual([
      'inspect szechuan-lab-api-1',
      'kill szechuan-lab-api-1',
      'inspect szechuan-lab-api-1',
      'start szechuan-lab-api-1',
      'inspect szechuan-lab-api-1',
    ])
    expect(log).toMatchObject({
      downtimes: [{ container: 'szechuan-lab-api-1', killedAt: null, startedAt: 2000 }],
      failure:
        "Error: Docker hadn't restarted szechuan-lab-api-1 when the injector checked it before the kill, but reading it after the kill failed, so a restart since can't be ruled out: Error: Docker did not answer for szechuan-lab-api-1",
    })
    const [downtime] = log.downtimes
    const startCalledAt = engine.startCalledAt.get('szechuan-lab-api-1')
    if (!downtime || startCalledAt === undefined || log.clockOffsetMs === null) throw new Error('the injector logged no start')
    expect(startCalledAt + log.clockOffsetMs).toBeGreaterThanOrEqual(downtime.startScheduledAt)
  })

  it('kills the worker whose connection holds the lock under queue, says it was idle, and fails when no one holds the lock for the second kill', async () => {
    const database = await aDatabase()

    await withClient(admin, (db) =>
      withClient(database.as('queue 7 szechuan-lab-worker-2'), async (holder) => {
        await holder.query('SELECT pg_advisory_lock(1)')
        holder.on('error', () => undefined)
        const engine = aRecordingEngine({ onKill: terminatingKeeper(db, 7) })

        const log = await inject(admin, aDropLongStarted(database.name), { fault: 'worker-killed', engine, ...probedBy(aHealthProbe()) }, 'queue')

        expect(engine.calls).toEqual([
          'inspect szechuan-lab-worker-1',
          'inspect szechuan-lab-worker-2',
          'kill szechuan-lab-worker-2',
          'inspect szechuan-lab-worker-2',
          'start szechuan-lab-worker-2',
          'inspect szechuan-lab-worker-2',
          'inspect szechuan-lab-worker-1',
          'inspect szechuan-lab-worker-2',
        ])
        expect(log.downtimes).toMatchObject([{ container: 'szechuan-lab-worker-2', keeper: { statementRunning: false, takenOverAfterMs: null } }])
        expect(log.failure).toContain('no worker held the lock of drop 7 when its kill was due')
      }),
    )
  })
})

describe("a lock holder's kill", () => {
  it('checks every watched worker before the kill is due, all at once, then looks the keeper up and logs how long that took', async () => {
    const database = await aDatabase()

    await withClient(admin, (db) =>
      withClient(database.as('queue 7 szechuan-lab-worker-2'), async (holder) => {
        await holder.query('SELECT pg_advisory_lock(1)')
        holder.on('error', () => undefined)
        const engine = aRecordingEngine({ onKill: terminatingKeeper(db, 7), timeOf: () => delay(20).then(() => Date.now()) })
        const clock = await vmClock(db)
        const drop = { database: database.name, id: 7, startsAt: clock.now() + 300 - 1000 }
        const downtimes: Downtime[] = []

        await injectKill(
          { db, admin, drop, clock, engine, watched: ['szechuan-lab-worker-1', 'szechuan-lab-worker-2'] },
          { afterStartMs: 1000, victim: { kind: 'lock holder' } },
          downtimes,
        )

        const [downtime] = downtimes
        const [firstChecked, secondChecked] = engine.answers
        const secondAsked = engine.calledAt[1]
        if (!downtime || !firstChecked || !secondChecked || secondAsked === undefined) throw new Error('the injector logged no kill')
        expect(engine.calls.slice(0, 3)).toEqual(['inspect szechuan-lab-worker-1', 'inspect szechuan-lab-worker-2', 'kill szechuan-lab-worker-2'])
        expect(secondAsked).toBeLessThan(firstChecked.at)
        expect(Math.max(firstChecked.at, secondChecked.at) + clock.offsetMs).toBeLessThan(downtime.killScheduledAt)
        expect(downtime.lookupMs).toBeGreaterThan(0)
        expect(downtime.killSentAt).toBeGreaterThanOrEqual(downtime.killScheduledAt + (downtime.lookupMs ?? 0))
      }),
    )
  })
})

describe('a restarted container serving again', () => {
  it("takes the probe's own send time of the first health check that answered after the start, with the answer's time, and stops the probe", async () => {
    const engine = aRecordingEngine()
    const health = aHealthProbe([
      answered('szechuan-lab-api-1', 1500, 1510),
      answered('szechuan-lab-api-1', 3100, 3104, { ok: false, status: null, error: 'ECONNREFUSED' }),
      answered('szechuan-lab-api-1', 3160, 3171),
    ])

    const log = await inject(admin, aDropLongStarted(), { fault: 'api-killed', engine, ...probedBy(health) }, 'update')

    expect(log.downtimes).toMatchObject([{ container: 'szechuan-lab-api-1', startedAt: 3000, servedAt: 3160, servedAnsweredAt: 3171, lastProbeError: null }])
    expect(health.stopped()).toBe(true)
  })

  it("never holds the next kill for a recovery, and leaves a container that never served unreadable with the probe's last answer", async () => {
    const engine = aRecordingEngine()
    const health = aHealthProbe([answered('szechuan-lab-worker-1', 9000, 9001, { ok: false, status: null, error: 'ECONNREFUSED' })])

    const log = await inject(admin, aDropLongStarted(), { fault: 'worker-killed', engine, ...probedBy(health) }, 'update')

    expect(engine.calls.filter((call) => call.startsWith('kill'))).toEqual(['kill szechuan-lab-worker-1', 'kill szechuan-lab-worker-2'])
    expect(log).toMatchObject({
      failure: null,
      downtimes: [
        { container: 'szechuan-lab-worker-1', servedAt: null, lastProbeError: 'ECONNREFUSED' },
        { container: 'szechuan-lab-worker-2', servedAt: null, lastProbeError: 'the probe never answered' },
      ],
    })
    expect(faultProblems(log)).toEqual(
      expect.arrayContaining([
        "szechuan-lab-worker-1 never answered its health check within 60 s of the drop's start, the last probe saying ECONNREFUSED",
        "szechuan-lab-worker-2 never answered its health check within 60 s of the drop's start, the last probe saying the probe never answered",
      ]),
    )
  })
})

describe('waiting for a restarted container', () => {
  const soon = async () => (await withClient(admin, databaseClock)) - 5400

  it('waits for an answer that comes after its kills are done, and takes the first one then', async () => {
    const engine = aRecordingEngine({ timeOf: () => withClient(admin, databaseClock) })
    const samples: HealthSample[] = []
    const health = aHealthProbe(samples)
    const answering = delay(300).then(async () => {
      const at = await withClient(admin, databaseClock)
      samples.push(answered('szechuan-lab-api-1', at, at + 3))
    })

    const log = await inject(
      admin,
      { database: 'szechuan_none', id: 7, startsAt: await soon() },
      { fault: 'api-killed', engine, ...probedBy(health) },
      'update',
    )
    await answering

    expect(log.downtimes[0]?.servedAt).toBe(samples[0]?.sentAt)
    expect(health.stopped()).toBe(true)
  })

  it('credits the earliest-sent ask that came back ok, even when an ask sent after it answered first', async () => {
    const engine = aRecordingEngine({ timeOf: () => withClient(admin, databaseClock) })
    const samples: HealthSample[] = []
    const health = aHealthProbe(samples)
    const answering = delay(300).then(async () => {
      const at = await withClient(admin, databaseClock)
      samples.push(answered('szechuan-lab-api-1', at + 50, at + 52))
      await delay(500)
      samples.push(answered('szechuan-lab-api-1', at, at + 560))
    })

    const log = await inject(
      admin,
      { database: 'szechuan_none', id: 7, startsAt: await soon() },
      { fault: 'api-killed', engine, ...probedBy(health) },
      'update',
    )
    await answering

    expect(log.downtimes).toMatchObject([{ servedAt: samples[1]?.sentAt, servedAnsweredAt: samples[1]?.at }])
  })

  it('stops waiting when the probe itself dies, and gives its failure as the last answer', async () => {
    const engine = aRecordingEngine({ timeOf: () => withClient(admin, databaseClock) })
    const startedWaiting = Date.now()

    const log = await inject(
      admin,
      { database: 'szechuan_none', id: 7, startsAt: await soon() },
      { fault: 'api-killed', engine, ...probedBy(aHealthProbe([], 'the process exited with 1')) },
      'update',
    )

    expect(Date.now() - startedWaiting).toBeLessThan(10_000)
    expect(log.downtimes).toMatchObject([{ servedAt: null, lastProbeError: 'the process exited with 1' }])
  })

  it("gives a kill whose time Docker couldn't report no recovery and no serving problem, since its span can't be read", async () => {
    const engine = aRecordingEngine({ failsToRead: 'szechuan-lab-api-1' })

    const log = await inject(admin, aDropLongStarted(), { fault: 'api-killed', engine, ...probedBy(aHealthProbe()) }, 'update')

    expect(log.downtimes).toMatchObject([{ killedAt: null, servedAt: null }])
    expect(faultProblems(log).some((problem) => problem.includes('health check'))).toBe(false)
  })

  it('reports a restarted app that answers with an error by its status', async () => {
    const engine = aRecordingEngine()
    const health = aHealthProbe([answered('szechuan-lab-api-1', 9000, 9001, { ok: false, status: 503 })])

    const log = await inject(admin, aDropLongStarted(), { fault: 'api-killed', engine, ...probedBy(health) }, 'update')

    expect(log.downtimes).toMatchObject([{ servedAt: null, lastProbeError: 'HTTP 503' }])
  })

  it("credits each life of a container only with answers sent before its next kill, so a keeper killed twice can't borrow a later answer", async () => {
    await withClient(admin, async (db) => {
      const injection = { db, admin, drop: aDropLongStarted(), clock: await vmClock(db) }
      const first = aDowntime({ killScheduledAt: 1000, killedAt: 1020, startedAt: 6040, servedAt: null, servedAnsweredAt: null })
      const second = aDowntime({ killScheduledAt: 12_000, killedAt: 12_030, startedAt: 17_040, servedAt: null, servedAnsweredAt: null })

      await servedAgain(injection, aHealthProbe([answered('szechuan-lab-worker-1', 17_500, 17_510)]), [first, second])

      expect([first.servedAt, second.servedAt]).toEqual([null, 17_500])
    })
  })

  it("refuses to kill a container the probe doesn't watch, since its recovery couldn't be read", async () => {
    const engine = aRecordingEngine()

    const log = await inject(admin, aDropLongStarted(), { fault: 'api-killed', engine, ...probedBy(aHealthProbe(), ['szechuan-lab-api-2']) }, 'update')

    expect(engine.calls).toEqual([])
    expect(log.failure).toBe(
      "Error: szechuan-lab-api-1 isn't among the containers the health probe watches (szechuan-lab-api-2), so its recovery couldn't be read",
    )
  })
})

describe('choosing what to kill', () => {
  it('refuses a container Docker restarted before its kill was due when it checks it, before the wait, and neither kills nor starts it', async () => {
    const engine = aRecordingEngine({ restartedByDocker: 'szechuan-lab-worker-1' })

    const log = await inject(admin, aDropLongStarted(), { fault: 'worker-killed', engine, ...probedBy(aHealthProbe()) }, 'update')

    expect(engine.calls).toEqual(['inspect szechuan-lab-worker-1'])
    expect(log.failure).toContain('szechuan-lab-worker-1 has a Docker restart count of 1')
  })

  it("refuses a container Docker restarted after the check by the count it reads after the kill, which a kill doesn't reset, and starts it again on time, though that start resets the count", async () => {
    const engine = aRecordingEngine({ restartedAfterItsCheck: 'szechuan-lab-api-1' })
    const startsAt = (await withClient(admin, databaseClock)) - 100

    const log = await inject(admin, { database: 'szechuan_none', id: 7, startsAt }, { fault: 'api-killed', engine, ...probedBy(aHealthProbe()) }, 'update')

    expect(engine.calls).toEqual([
      'inspect szechuan-lab-api-1',
      'kill szechuan-lab-api-1',
      'inspect szechuan-lab-api-1',
      'start szechuan-lab-api-1',
      'inspect szechuan-lab-api-1',
    ])
    expect(log.failure).toContain('szechuan-lab-api-1 has a Docker restart count of 1')
    const [downtime] = log.downtimes
    const startCalledAt = engine.startCalledAt.get('szechuan-lab-api-1')
    if (!downtime || startCalledAt === undefined || log.clockOffsetMs === null) throw new Error('the injector logged no start')
    expect(startCalledAt + log.clockOffsetMs).toBeGreaterThanOrEqual(downtime.startScheduledAt)
    expect(engine.restartCountOf('szechuan-lab-api-1')).toBe(0)
  })

  it('checks the label before the kill is due, so the kill is the first call to Docker once it is, and logs when the kill and the start were sent', async () => {
    const engine = aRecordingEngine()
    const startsAt = (await withClient(admin, databaseClock)) + 300

    const log = await inject(admin, { database: 'szechuan_none', id: 7, startsAt }, { fault: 'api-killed', engine, ...probedBy(aHealthProbe()) }, 'update')

    const kill = engine.calls.indexOf('kill szechuan-lab-api-1')
    const [downtime] = log.downtimes
    const [checkedAt] = engine.calledAt
    const killCalledAt = engine.calledAt[kill]
    const startCalledAt = engine.startCalledAt.get('szechuan-lab-api-1')
    if (!downtime || checkedAt === undefined || killCalledAt === undefined || startCalledAt === undefined || log.clockOffsetMs === null)
      throw new Error('the injector logged no kill')
    expect(engine.calls.slice(0, kill)).toEqual(['inspect szechuan-lab-api-1'])
    expect(checkedAt + log.clockOffsetMs).toBeLessThan(downtime.killScheduledAt)
    expect(downtime.killSentAt).toBeGreaterThanOrEqual(downtime.killScheduledAt)
    expect(downtime.killSentAt).toBeLessThanOrEqual(killCalledAt + log.clockOffsetMs)
    expect(downtime.startSentAt).toBeGreaterThanOrEqual(downtime.startScheduledAt)
    expect(downtime.startSentAt).toBeLessThanOrEqual(startCalledAt + log.clockOffsetMs)
  })

  it("neither kills nor starts a container that doesn't carry the lab's label, whatever its name", async () => {
    const engine = aRecordingEngine({ unlabelled: 'szechuan-lab-api-1' })

    const log = await inject(admin, aDropLongStarted(), { fault: 'api-killed', engine, ...probedBy(aHealthProbe()) }, 'update')

    expect(engine.calls).toEqual(['inspect szechuan-lab-api-1'])
    expect(log).toMatchObject({ downtimes: [], failure: 'Error: szechuan-lab-api-1 carries no szechuan-lab label, so the injector leaves it alone' })
  })

  it("refuses to kill a keeper whose host is no lab worker, so a stray connection can't point the injector at another container", async () => {
    const database = await aDatabase()

    await withClient(database.as('queue 7 3f9a1c2b7d4e'), async (stranger) => {
      await stranger.query('SELECT pg_advisory_lock(1)')
      const engine = aRecordingEngine()

      const log = await inject(admin, aDropLongStarted(database.name), { fault: 'worker-killed', engine, ...probedBy(aHealthProbe()) }, 'queue')

      expect(engine.calls).toEqual(['inspect szechuan-lab-worker-1', 'inspect szechuan-lab-worker-2'])
      expect(log.failure).toContain('runs on 3f9a1c2b7d4e, which is no lab worker')
    })
  })
})

async function aRoleWithOneConnection(): Promise<string> {
  const role = `szechuan_test_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  await withClient(admin, (db) => db.query(`CREATE ROLE ${role} LOGIN PASSWORD 'szechuan' CONNECTION LIMIT 1`))
  onTestFinished(async () => {
    await withClient(admin, (db) => db.query(`DROP ROLE ${role}`))
  })
  const url = new URL(admin)
  url.username = role
  url.password = 'szechuan'
  return url.toString()
}

describe('slowing the link to Postgres', () => {
  const aDropWhoseRestoreIsDueSoon = async () => ({ database: 'szechuan_none', id: 7, startsAt: (await withClient(admin, databaseClock)) - 9500 })

  it('adds the toxics at once when their time has passed, takes them out on time by the database clock, probes both paths at rest and after each change, and calls a link that never slowed unusable', async () => {
    const link = aRecordingLink()

    const log = await inject(admin, await aDropWhoseRestoreIsDueSoon(), { fault: 'postgres-slowed', link }, 'update')

    expect(link.calls).toEqual(['slow', 'restore'])
    expect(log).toMatchObject({ downtimes: [], failure: null, slowdown: { slowed: { toxics: latencyToxics }, restored: { toxics: [] } } })
    const { slowdown } = log
    if (!slowdown?.restored.answeredAt) throw new Error('the injector logged no restore')
    expect(slowdown.restored.answeredAt).toBeGreaterThanOrEqual(slowdown.restored.scheduledAt)
    expect([slowdown.idle, slowdown.slowed.probe, slowdown.restored.probe].map((probe) => probe?.length)).toEqual([5, 5, 5])
    expect(faultProblems(log)).toContainEqual(expect.stringContaining('after the slowdown the probe through Toxiproxy was'))
  })

  it('takes the toxics out at their time even when adding them failed, and logs the failure rather than throwing', async () => {
    const link = aRecordingLink({ refusesToSlow: true })

    const log = await inject(admin, await aDropWhoseRestoreIsDueSoon(), { fault: 'postgres-slowed', link }, 'update')

    expect(link.calls).toEqual(['slow', 'restore'])
    expect(log).toMatchObject({
      failure: 'Error: Toxiproxy refused the toxics',
      slowdown: { slowed: { answeredAt: null, toxics: null }, restored: { toxics: [] } },
    })
    const restoredAt = log.slowdown?.restored.answeredAt
    if (!log.slowdown || !restoredAt) throw new Error('the injector logged no restore')
    expect(restoredAt).toBeGreaterThanOrEqual(log.slowdown.restored.scheduledAt)
  })

  it('takes the toxics out at their time even when it cannot open the connection that stamps the restore, and logs why', async () => {
    const link = aRecordingLink()

    const log = await inject(await aRoleWithOneConnection(), await aDropWhoseRestoreIsDueSoon(), { fault: 'postgres-slowed', link }, 'update')

    expect(link.calls).toEqual(['slow', 'restore'])
    expect(log.failure).toContain('too many connections for role')
  })
})

describe('measuring a takeover', () => {
  it("measures the takeover from the kill's time on the injector's clock, and sees a standby that was already waiting by its second look", async () => {
    const database = await aDatabase()

    await withClient(admin, (db) =>
      withClient(database.as('queue 7 szechuan-lab-worker-2'), (holder) =>
        withClient(database.as('queue 7 szechuan-lab-worker-1'), async (standby) => {
          await holder.query('SELECT pg_advisory_lock(1)')
          holder.on('error', () => undefined)
          const waiting = standby.query('SELECT pg_advisory_lock(1)')
          const engine = aRecordingEngine({ onKill: terminatingKeeper(db, 7), timeOf: () => databaseClock(db), refusesToStart: 'szechuan-lab-worker-2' })

          const log = await inject(
            admin,
            { database: database.name, id: 7, startsAt: (await databaseClock(db)) - 2000 },
            { fault: 'worker-killed', engine, ...probedBy(aHealthProbe()) },
            'queue',
          )
          await waiting

          const takenOverAfterMs = log.downtimes[0]?.keeper?.takenOverAfterMs
          if (takenOverAfterMs === null || takenOverAfterMs === undefined) throw new Error('the injector measured no takeover')
          expect(takenOverAfterMs).toBeGreaterThanOrEqual(0)
          expect(takenOverAfterMs).toBeLessThan(2 * takeoverPollMs)
          expect(log.failure).toContain('Docker refused to start szechuan-lab-worker-2')
        }),
      ),
    )
  })
})

describe("finding the worker that holds a run's drop", () => {
  it("names the host and the backend of the connection holding the drop's lock, not a standby named like it, and nothing when no one holds it", async () => {
    const database = await aDatabase()

    await withClient(admin, (db) =>
      withClient(database.as('slots 7 szechuan-lab-worker-1'), () =>
        withClient(database.as('slots 7 szechuan-lab-worker-2'), async (holder) => {
          expect(await lockHolder(db, database.name, 7)).toBeUndefined()
          await holder.query('SELECT pg_advisory_lock(1)')
          const { rows } = await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')

          expect(await lockHolder(db, database.name, 7)).toEqual({ pid: rows[0]?.pid, host: 'szechuan-lab-worker-2', statementRunning: false })
        }),
      ),
    )
  })

  it("leaves out advisory locks that aren't this drop's keeper's, such as another drop's or an unnamed connection's", async () => {
    const database = await aDatabase()

    await withClient(admin, (db) =>
      withClient(database.as('slots 8 szechuan-lab-worker-1'), (otherDrop) =>
        withClient(databaseUrl(admin, database.name), async (unnamed) => {
          await otherDrop.query('SELECT pg_advisory_lock(1)')
          await unnamed.query('SELECT pg_advisory_lock(2)')

          expect(await lockHolder(db, database.name, 7)).toBeUndefined()
        }),
      ),
    )
  })

  it('says whether the holder is in the middle of a statement, which keeps its lock until the statement ends', async () => {
    const database = await aDatabase()

    await withClient(admin, (db) =>
      withClient(database.as('queue 7 szechuan-lab-worker-1'), async (holder) => {
        const sleeping = holder.query('SELECT pg_advisory_lock(1), pg_sleep(2)')

        await expect.poll(() => lockHolder(db, database.name, 7), { timeout: 1500 }).toMatchObject({ statementRunning: true })
        await sleeping
      }),
    )
  })

  it('refuses to pick one of two holders of a drop, since a drop has one keeper', async () => {
    const database = await aDatabase()

    await withClient(admin, (db) =>
      withClient(database.as('slots 7 szechuan-lab-worker-1'), (first) =>
        withClient(database.as('queue 7 szechuan-lab-worker-2'), async (second) => {
          await first.query('SELECT pg_advisory_lock(1)')
          await second.query('SELECT pg_advisory_lock(2)')

          await expect(lockHolder(db, database.name, 7)).rejects.toThrow('2 connections hold the lock of drop 7')
        }),
      ),
    )
  })
})

function aRedisSidecar({ refusedPings = 0, truncateFails = false, infoFailsAfterStart = false } = {}): (
  command: readonly string[],
  calls: readonly string[],
) => Executed {
  let size = 900
  let pings = 0
  return ([program, ...args], calls) => {
    const starts = calls.filter((call) => call === 'start szechuan-lab-redis' || call === 'restart szechuan-lab-redis').length
    if (program === 'redis-cli' && args.includes('INFO')) {
      if (infoFailsAfterStart && starts > 0) return { exitCode: 1, output: 'Could not connect to Redis at szechuan-lab-redis:6379: Connection refused\r\n' }
      return { exitCode: 0, output: `# Server\r\nrun_id:run${String(starts)}\r\n` }
    }
    if (program === 'redis-cli' && args.includes('PING')) {
      pings += 1
      return pings > refusedPings
        ? { exitCode: 0, output: 'PONG\r\n' }
        : { exitCode: 1, output: 'Could not connect to Redis at szechuan-lab-redis:6379: Connection refused\r\n' }
    }
    if (program === 'stat') return { exitCode: 0, output: `${String(size)}\r\n` }
    if (program === 'truncate') {
      if (truncateFails) return { exitCode: 1, output: 'truncate: Permission denied\r\n' }
      size = Number(args[1])
    }
    return { exitCode: 0, output: '' }
  }
}

describe('restarting Redis', () => {
  const sidecar = 'exec szechuan-lab-aof-sidecar'
  const ping = `${sidecar} redis-cli -h szechuan-lab-redis -t 0.1 PING`
  const runId = `${sidecar} redis-cli -h szechuan-lab-redis -t 1 INFO server`
  const anAofSidecar = (records: AofRecord[] = [], failure?: string): AofSampler => ({ records, failure: () => failure })
  const noAof = anAofSidecar()

  it("kills Redis, starts it again at once, and logs Docker's times, its first answer on the database clock, its run ids and its address", async () => {
    const engine = aRecordingEngine({ answer: aRedisSidecar() })

    const log = await inject(admin, aDropLongStarted(), { fault: 'redis-killed', engine, aof: noAof }, 'redis')

    expect(engine.calls).toEqual([
      'inspect szechuan-lab-redis',
      runId,
      'kill szechuan-lab-redis',
      'start szechuan-lab-redis',
      'inspect szechuan-lab-redis',
      ping,
      runId,
      'logs szechuan-lab-redis',
    ])
    expect(log).toMatchObject({
      failure: null,
      outage: {
        stoppedAt: 2000,
        startedAt: 2000,
        runIds: { before: 'run0', after: 'run1' },
        addresses: { before: '172.30.0.2', after: '172.30.0.2' },
        cut: null,
        loadWarnings: [],
      },
    })
    expect(log.outage?.answeredAt).toEqual(expect.any(Number))
    expect(log.outage?.answerSentAt ?? Infinity).toBeLessThanOrEqual(log.outage?.answeredAt ?? -Infinity)
  })

  it('cuts the AOF back to the size it had a second before the kill, between the kill and the start, and logs the lost window', async () => {
    const engine = aRecordingEngine({ answer: aRedisSidecar() })
    const records = [
      { at: 540, size: 100, modifiedAt: 500 },
      { at: 1040, size: 300, modifiedAt: 1000 },
      { at: 1540, size: 600, modifiedAt: 1500 },
    ]

    const log = await inject(admin, aDropLongStarted(), { fault: 'redis-tail-lost', engine, aof: anAofSidecar(records) }, 'redis')

    const file = '/data/appendonlydir/appendonly.aof.1.incr.aof'
    expect(engine.calls.slice(2, 9)).toEqual([
      'kill szechuan-lab-redis',
      'inspect szechuan-lab-redis',
      `${sidecar} stat -c %s ${file}`,
      `${sidecar} truncate -s 300 ${file}`,
      `${sidecar} stat -c %s ${file}`,
      'start szechuan-lab-redis',
      'inspect szechuan-lab-redis',
    ])
    expect(log).toMatchObject({
      failure: null,
      outage: { cut: { cutBackTo: 1000, lostWindowMs: 1000, firstLostWriteAt: 1500, lostWritesMs: 500, sizeBefore: 900, target: 300, sizeAfter: 300 } },
    })
    expect(log.outage?.stopSentAt).toEqual(expect.any(Number))
  })

  it('stops Redis, empties its data directory and starts it again for a wipe, and restarts it through Docker for a graceful restart', async () => {
    const wiping = aRecordingEngine({ answer: aRedisSidecar() })
    const restarting = aRecordingEngine({ answer: aRedisSidecar() })

    const wiped = await inject(admin, aDropLongStarted(), { fault: 'redis-wiped', engine: wiping, aof: noAof }, 'redis')
    const restarted = await inject(admin, aDropLongStarted(), { fault: 'redis-restarted', engine: restarting, aof: noAof }, 'redis')

    expect(wiping.calls.slice(2, 5)).toEqual([
      'stop szechuan-lab-redis',
      `${sidecar} sh -c find /data -mindepth 1 -delete && ls -A /data`,
      'start szechuan-lab-redis',
    ])
    expect(wiped).toMatchObject({ failure: null, outage: { emptied: true, runIds: { before: 'run0', after: 'run1' } } })
    expect(restarting.calls.slice(2, 4)).toEqual(['restart szechuan-lab-redis', 'inspect szechuan-lab-redis'])
    expect(restarting.calls).not.toContain('start szechuan-lab-redis')
    expect(restarted).toMatchObject({ failure: null, outage: { runIds: { before: 'run0', after: 'run1' } } })
  })

  it('starts Redis after a restart call that failed, as after a failed kill, so a restart Docker half did never leaves Redis down', async () => {
    const engine = aRecordingEngine({ refusesToRestart: 'szechuan-lab-redis', answer: aRedisSidecar() })

    const log = await inject(admin, aDropLongStarted(), { fault: 'redis-restarted', engine, aof: noAof }, 'redis')

    expect(engine.calls.slice(2, 4)).toEqual(['restart szechuan-lab-redis', 'start szechuan-lab-redis'])
    expect(log.failure).toBe('Error: Docker did not answer the restart of szechuan-lab-redis')
  })

  it('asks Redis every 50 ms until it answers, and starts it again even when the cut failed, logging why', async () => {
    const refusing = aRecordingEngine({ answer: aRedisSidecar({ refusedPings: 2 }) })
    const failingCut = aRecordingEngine({ answer: aRedisSidecar({ truncateFails: true }) })
    const records = [{ at: 1040, size: 300, modifiedAt: 1000 }]

    const answeredLate = await inject(admin, aDropLongStarted(), { fault: 'redis-killed', engine: refusing, aof: noAof }, 'redis')
    const cutFailed = await inject(admin, aDropLongStarted(), { fault: 'redis-tail-lost', engine: failingCut, aof: anAofSidecar(records) }, 'redis')

    expect(refusing.calls.filter((call) => call.endsWith('PING'))).toHaveLength(3)
    expect(answeredLate.outage?.answeredAt).toEqual(expect.any(Number))
    expect(failingCut.calls).toContain('start szechuan-lab-redis')
    expect(cutFailed.failure).toContain('truncate: Permission denied')
  })

  it('keeps the lines in which Redis reports loading a cut AOF short of a whole command, and the run is unusable for them', async () => {
    const shortRead = '1:M 08 Nov 2026 02:47:38.689 # !!! Warning: short read while loading the AOF file appendonly.aof.1.incr.aof!!!'
    const truncated = '1:M 08 Nov 2026 02:47:38.689 # !!! Truncating the AOF appendonly.aof.1.incr.aof at offset 8130 !!!'
    const engine = aRecordingEngine({
      answer: aRedisSidecar(),
      redisLog: `1:M 08 Nov 2026 02:47:38.687 * Reading RDB base file on AOF loading...\n${shortRead}\n${truncated}\n`,
    })

    const log = await inject(admin, aDropLongStarted(), { fault: 'redis-killed', engine, aof: noAof }, 'redis')

    expect(log.outage?.loadWarnings).toEqual([shortRead, truncated])
    expect(faultProblems(log)).toContain(`Redis loaded the cut AOF short of a whole command: ${shortRead}`)
    expect(faultProblems(log)).toContain(`Redis loaded the cut AOF short of a whole command: ${truncated}`)
  })

  it('leaves Redis alone when it carries no lab label or Docker has restarted it, and sends it no stop', async () => {
    const unlabelled = aRecordingEngine({ unlabelled: 'szechuan-lab-redis', answer: aRedisSidecar() })
    const restarted = aRecordingEngine({ restartedByDocker: 'szechuan-lab-redis', answer: aRedisSidecar() })

    const unlabelledLog = await inject(admin, aDropLongStarted(), { fault: 'redis-killed', engine: unlabelled, aof: noAof }, 'redis')
    const restartedLog = await inject(admin, aDropLongStarted(), { fault: 'redis-restarted', engine: restarted, aof: noAof }, 'redis')

    expect(unlabelled.calls).toEqual(['inspect szechuan-lab-redis'])
    expect(restarted.calls).toEqual(['inspect szechuan-lab-redis'])
    expect(unlabelledLog.failure).toBe('Error: szechuan-lab-redis carries no szechuan-lab label, so the injector leaves it alone')
    expect(restartedLog.failure).toBe('Error: szechuan-lab-redis has a Docker restart count of 1, so Docker restarted it, not the fault injector')
  })

  it('cuts nothing when the AOF sidecar failed before the cut, since its last record may be stale, and still starts Redis', async () => {
    const engine = aRecordingEngine({ answer: aRedisSidecar() })
    const records = [{ at: 1040, size: 300, modifiedAt: 1000 }]

    const log = await inject(
      admin,
      aDropLongStarted(),
      { fault: 'redis-tail-lost', engine, aof: anAofSidecar(records, 'the AOF sampler exited with 137') },
      'redis',
    )

    expect(engine.calls.filter((call) => call.includes('truncate'))).toEqual([])
    expect(engine.calls).toContain('start szechuan-lab-redis')
    expect(log.failure).toBe('Error: the AOF sidecar failed before the cut, so its last record may be stale: the AOF sampler exited with 137')
    expect(faultProblems(log)).toContain(`the fault injector failed: ${String(log.failure)}`)
  })

  it("logs no run id when redis-cli couldn't read it, and the run is unusable for it", async () => {
    const engine = aRecordingEngine({ answer: aRedisSidecar({ infoFailsAfterStart: true }) })

    const log = await inject(admin, aDropLongStarted(), { fault: 'redis-killed', engine, aof: noAof }, 'redis')

    expect(log.outage?.runIds).toEqual({ before: 'run0', after: null })
    expect(faultProblems(log)).toContain("Redis's run id couldn't be read after it answered, so nothing shows a new process came back")
  })
})
