import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { slotSampleScript } from '@szechuan/invariants'
import { describe, expect, it } from 'vitest'
import { type Host, laptop } from '../src/host.ts'
import { repo } from '../src/repo.ts'
import { activitySamplerCommand, aofSamplerCommand, clockSamplerCommand, slotSamplerCommand, vmSamplerCommand } from '../src/samplers.ts'
import {
  apiOrigins,
  appOrigin,
  clientCommand,
  cpuSplit,
  createNetwork,
  defaultDatabase,
  dockerTime,
  images,
  labActivitySampler,
  labAofSidecar,
  labClockSampler,
  labSlotSampler,
  labVmSampler,
  readLoopDelays,
  readRunLogs,
  redisData,
  removeRunRedis,
  removeSystem,
  runRedisSettings,
  seriesSplit,
  startApis,
  startPostgres,
  startRedis,
  startToxiproxy,
  startWorkers,
  stoppedOf,
  systemStates,
} from '../src/system.ts'
import { aFakeToxiproxy } from './fake-toxiproxy.ts'

function recordingHost(): Host & { started: string[][] } {
  const started: string[][] = []
  return {
    local: true,
    started,
    docker: (args) => {
      if (args[0] === 'run') started.push([...args])
      return Promise.resolve('')
    },
    logs: () => Promise.resolve(),
  }
}

function runOption(args: readonly string[], name: string): string | undefined {
  const image = args.findIndex((arg) => Object.values<string>(images).includes(arg))
  if (image === -1) throw new Error(`no lab image in: ${args.join(' ')}`)
  const flag = args.slice(0, image).indexOf(name)
  return flag === -1 ? undefined : args[flag + 1]
}

const logDriver = (args: readonly string[]) => runOption(args, '--log-driver')

function inspectingHost(starts: string): Host {
  return { local: true, docker: (args) => Promise.resolve(args[0] === 'ps' ? 'a1\nb2\n' : starts), logs: () => Promise.resolve() }
}

describe('the lab system', () => {
  it('runs the same Postgres and Redis images as the dev stack and CI', () => {
    const compose = readFileSync(join(repo, 'docker-compose.yml'), 'utf8')
    expect([images.postgres, images.redis].filter((image) => !compose.includes(`image: ${image}\n`))).toEqual([])
  })

  it("keeps no Docker log of what the clients and the lab's samplers print, which dockerd would write outside the lab", () => {
    expect(logDriver(clientCommand(laptop, '12', images.loadgen, ['node']))).toBe('none')
    expect(logDriver(vmSamplerCommand(labVmSampler, 5))).toBe('none')
    expect(logDriver(slotSamplerCommand(labSlotSampler, 7, '0-11', '172.30.0.2'))).toBe('none')
    expect(logDriver(aofSamplerCommand(labAofSidecar, '0-11', '172.30.0.2'))).toBe('none')
    expect(logDriver(clockSamplerCommand(labClockSampler, '0-11'))).toBe('none')
    expect(logDriver(activitySamplerCommand(labActivitySampler, 'szechuan_run_1', '12-15'))).toBe('none')
  })

  it("puts every lab container in a cgroup of its own under the lab's, named for it or for the vCPUs a client is pinned to, so each keeps its own CPU weight and the VM sampler can read each one's CPU", async () => {
    const host = recordingHost()
    await startRedis(host, '0-11')
    await startApis(host, 2, defaultDatabase)

    expect(host.started.map((args) => runOption(args, '--cgroup-parent'))).toEqual([
      '/szechuan-lab/szechuan-lab-redis',
      '/szechuan-lab/szechuan-lab-api-1',
      '/szechuan-lab/szechuan-lab-api-2',
    ])
    expect(runOption(clientCommand(laptop, '12', images.loadgen, ['node']), '--cgroup-parent')).toBe('/szechuan-lab/szechuan-lab-client-12')
    expect(runOption(clientCommand(laptop, '12,13', images.loadgen, ['node']), '--cgroup-parent')).toBe('/szechuan-lab/szechuan-lab-client-12_13')
    expect(runOption(activitySamplerCommand(labActivitySampler, 'szechuan_run_1', '12-15'), '--cgroup-parent')).toBe(
      '/szechuan-lab/szechuan-lab-activity-sampler',
    )
  })

  it('gives a client no swap past its memory, so one that reaches its cap is killed and fails its run instead of paging', () => {
    const command = clientCommand(laptop, '12', images.loadgen, ['node'])
    expect([runOption(command, '--memory'), runOption(command, '--memory-swap')]).toEqual(['1g', '1g'])
  })

  it("samples the VM's clocks from a lab container on the system's vCPUs", () => {
    const command = clockSamplerCommand(labClockSampler, '0-11')

    expect(runOption(command, '--label')).toBe('szechuan-lab')
    expect(runOption(command, '--cgroup-parent')).toBe('/szechuan-lab/szechuan-lab-clock-sampler')
    expect(runOption(command, '--cpuset-cpus')).toBe('0-11')
    expect(command.slice(command.indexOf(images.python), -1)).toEqual([images.python, 'python3', '-c'])
  })

  it("samples a redis drop's free set and pending claims from the lab network on the system's vCPUs, by Redis's clock, and reconnects at Redis's address when Redis restarts", () => {
    const command = slotSamplerCommand(labSlotSampler, 7, '0-11', '172.30.0.2')

    expect(runOption(command, '--network')).toBe('szechuan-lab')
    expect(runOption(command, '--add-host')).toBe('szechuan-lab-redis:172.30.0.2')
    expect(runOption(command, '--cpuset-cpus')).toBe('0-11')
    expect(command.slice(command.indexOf(images.redis) + 1)).toEqual([
      'sh',
      '-c',
      'while :; do redis-cli "$@"; sleep 0.05; done',
      'sh',
      '-h',
      'szechuan-lab-redis',
      '-t',
      '0.1',
      '--json',
      '-r',
      '-1',
      '-i',
      '0.1',
      'EVAL',
      slotSampleScript,
      '2',
      'drop:7:free',
      'drop:7:pending',
    ])
  })

  it("records the size and the time of the last write of the AOF's incremental file every 100 ms, beside Redis and on its data volume", () => {
    const command = aofSamplerCommand(labAofSidecar, '0-11', '172.30.0.2')

    expect(runOption(command, '--add-host')).toBe('szechuan-lab-redis:172.30.0.2')
    expect(runOption(command, '-v')).toBe('szechuan-lab-redis-data:/data')
    expect(command.slice(command.indexOf(images.redis) + 1)).toEqual([
      'sh',
      '-c',
      "while :; do stat -c '%s %y' /data/appendonlydir/appendonly.aof.1.incr.aof 2>/dev/null || echo missing; sleep 0.1; done",
    ])
  })

  it("keeps a run's Redis data on a labelled volume of its own, created before Redis starts, so a fault can cut or wipe it while Redis is down", async () => {
    const host = recordingHost()
    const asked: string[][] = []
    const watching: Host = {
      ...host,
      docker: (args) => {
        asked.push([...args])
        return host.docker(args)
      },
    }

    await startRedis(watching, '0-11', runRedisSettings, redisData)

    expect(asked.slice(0, 2)).toEqual([
      ['volume', 'ls', '--quiet', '--filter', 'name=szechuan-lab-redis-data'],
      ['volume', 'create', '--label', 'szechuan-lab', 'szechuan-lab-redis-data'],
    ])
    expect(host.started[0] && runOption(host.started[0], '-v')).toBe('szechuan-lab-redis-data:/data')
  })

  it("refuses to start a run's Redis on a volume an earlier run left behind, since Redis would load that run's AOF, and minds no volume of another name", async () => {
    const asked: string[][] = []
    const listing = (volumes: string): Host => ({
      local: true,
      docker: (args) => {
        asked.push([...args])
        return Promise.resolve(args[1] === 'ls' ? volumes : '')
      },
      logs: () => Promise.resolve(),
    })

    await expect(startRedis(listing('szechuan-lab-redis-data-old\nszechuan-lab-redis-data\n'), '0-11', runRedisSettings, redisData)).rejects.toThrow(
      "the volume szechuan-lab-redis-data is left from an earlier run, and its Redis would load that run's AOF",
    )
    expect(asked.map(([command, action]) => `${String(command)} ${String(action)}`)).toEqual(['volume ls'])
    await expect(startRedis(listing('szechuan-lab-redis-data-old\n'), '0-11', runRedisSettings, redisData)).resolves.toBeUndefined()
  })

  it("removes a run's Redis and its samplers, then its data volume, and still tries the volume when removing the containers failed", async () => {
    const asked: string[][] = []
    const host = (containersFail: boolean): Host => ({
      local: true,
      docker: (args) => {
        asked.push([...args])
        return containersFail && args[0] === 'rm' ? Promise.reject(new Error('Docker did not answer')) : Promise.resolve('')
      },
      logs: () => Promise.resolve(),
    })
    const removed = [
      ['rm', '-f', 'szechuan-lab-slot-sampler', 'szechuan-lab-aof-sidecar', 'szechuan-lab-redis'],
      ['volume', 'rm', '-f', 'szechuan-lab-redis-data'],
    ]

    await removeRunRedis(host(false))
    expect(asked).toEqual(removed)

    asked.length = 0
    await expect(removeRunRedis(host(true))).rejects.toThrow('Docker did not answer')
    expect(asked).toEqual(removed)
  })

  it("removes a volume a dead run left behind along with the lab's containers and network, so the next lab starts without it", async () => {
    const asked: string[][] = []
    const listed: Record<string, string> = {
      'ps -a -q --filter label=szechuan-lab': 'c1\n',
      'network ls -q --filter label=szechuan-lab': 'n1\n',
      'volume ls -q --filter label=szechuan-lab': 'szechuan-lab-redis-data\n',
    }
    const host: Host = {
      local: true,
      docker: (args) => {
        asked.push([...args])
        return Promise.resolve(listed[args.join(' ')] ?? '')
      },
      logs: () => Promise.resolve(),
    }

    await removeSystem(host)

    expect(asked).toContainEqual(['volume', 'rm', 'szechuan-lab-redis-data'])
  })

  it("starts a run's Redis with the AOF on and its automatic rewrite off, so a fault cuts the file it means to", async () => {
    const host = recordingHost()
    await startRedis(host, '0-11', runRedisSettings)
    const [redis] = host.started
    expect(redis?.slice(redis.indexOf('redis-server'))).toEqual([
      'redis-server',
      '--appendonly',
      'yes',
      '--appendfsync',
      'everysec',
      '--auto-aof-rewrite-percentage',
      '0',
    ])
  })

  it("makes the lab network on a subnet of its own and starts every lab Redis at a fixed address below the dynamic range, so a restart can't move it", async () => {
    const asked: string[][] = []
    const host = recordingHost()
    const watching: Host = {
      ...host,
      docker: (args) => {
        asked.push([...args])
        return host.docker(args)
      },
    }

    await createNetwork(watching)
    await startRedis(watching, '0-11')

    expect(asked[0]).toEqual(['network', 'create', '--label', 'szechuan-lab', '--subnet', '10.77.0.0/24', '--ip-range', '10.77.0.128/25', 'szechuan-lab'])
    expect(host.started[0] && runOption(host.started[0], '--ip')).toBe('10.77.0.10')
  })

  it("starts every app at a fixed address, and names exactly those addresses in appOrigin and the generator's API origins", async () => {
    const host = recordingHost()

    await startApis(host, 2, defaultDatabase)
    await startWorkers(host, 2, defaultDatabase)

    expect(host.started.map((args) => runOption(args, '--ip'))).toEqual(['10.77.0.21', '10.77.0.22', '10.77.0.31', '10.77.0.32'])
    expect([appOrigin('api', 1), appOrigin('api', 2), appOrigin('worker', 1), appOrigin('worker', 2)]).toEqual([
      'http://10.77.0.21:3150',
      'http://10.77.0.22:3150',
      'http://10.77.0.31:3151',
      'http://10.77.0.32:3151',
    ])
    expect(apiOrigins(2)).toBe('http://10.77.0.21:3150,http://10.77.0.22:3150')
  })

  it('keeps the logs of Postgres, Redis, the APIs and the workers', async () => {
    const host = recordingHost()
    await startPostgres(host)
    await startRedis(host)
    await startApis(host, 2, defaultDatabase)
    await startWorkers(host, 2, defaultDatabase)
    expect(host.started).toHaveLength(6)
    expect(host.started.map(logDriver)).not.toContain('none')
  })

  it("reads Docker's times to the fraction of a millisecond, and refuses anything else", () => {
    const second = Date.UTC(2026, 10, 5, 13, 7, 15)

    expect(dockerTime('2026-11-05T13:07:15.959123456Z') - second).toBeCloseTo(959.123456, 3)
    expect(dockerTime('2026-11-05T13:07:15Z')).toBe(second)
    expect(() => dockerTime('yesterday')).toThrow('Docker gave yesterday as a time')
  })

  it('reads whether each system container runs, was killed for its memory, when it started and how often Docker restarted it, with one inspect', async () => {
    const host = inspectingHost(
      '/szechuan-lab-postgres true false 2026-11-05T13:00:00.5Z 0\n/szechuan-lab-worker-1 false true 2026-11-05T13:07:16.25Z 0\n/szechuan-lab-api-2 false false 2026-11-05T13:07:17Z 2\n',
    )

    const states = await systemStates(host)

    expect(states).toEqual([
      { name: 'szechuan-lab-postgres', running: true, oomKilled: false, startedAt: Date.UTC(2026, 10, 5, 13, 0, 0, 500), restartCount: 0 },
      { name: 'szechuan-lab-worker-1', running: false, oomKilled: true, startedAt: Date.UTC(2026, 10, 5, 13, 7, 16, 250), restartCount: 0 },
      { name: 'szechuan-lab-api-2', running: false, oomKilled: false, startedAt: Date.UTC(2026, 10, 5, 13, 7, 17), restartCount: 2 },
    ])
    expect(stoppedOf(states)).toEqual(['szechuan-lab-worker-1 was killed for its memory', 'szechuan-lab-api-2 stopped'])
  })

  it("names each system container's host after the container, so a keeper's connection says which worker holds a drop", async () => {
    const host = recordingHost()
    await startWorkers(host, 2, defaultDatabase)
    expect(host.started.map((args) => runOption(args, '--hostname'))).toEqual(['szechuan-lab-worker-1', 'szechuan-lab-worker-2'])
  })

  it('points the APIs and the workers at Toxiproxy in a proxied run, and straight at Postgres otherwise', async () => {
    const host = recordingHost()
    await startApis(host, 1, 'szechuan_run_1', '0-11', 20, { postgres: 'proxied' })
    await startWorkers(host, 1, 'szechuan_run_1', '0-11', { postgres: 'proxied' })
    await startApis(host, 1, 'szechuan_run_1', '0-11')
    await startWorkers(host, 1, 'szechuan_run_1', '0-11')

    expect(host.started.map((args) => args.find((arg) => arg.startsWith('DATABASE_URL=')))).toEqual([
      'DATABASE_URL=postgresql://szechuan:szechuan@szechuan-lab-toxiproxy:5432/szechuan_run_1',
      'DATABASE_URL=postgresql://szechuan:szechuan@szechuan-lab-toxiproxy:5432/szechuan_run_1',
      'DATABASE_URL=postgresql://szechuan:szechuan@szechuan-lab-postgres:5432/szechuan_run_1',
      'DATABASE_URL=postgresql://szechuan:szechuan@szechuan-lab-postgres:5432/szechuan_run_1',
    ])
  })

  it("turns the APIs' limits off and the proof of work on unless a plan says otherwise, since every series so far measured purchase paths without the limits", async () => {
    const host = recordingHost()
    await startApis(host, 2, defaultDatabase)
    await startApis(host, 1, defaultDatabase, '0-11', 20, { postgres: 'direct' }, { defenses: { limits: true, proofOfWork: true } })
    await startApis(host, 1, defaultDatabase, '0-11', 20, { postgres: 'direct' }, { defenses: { limits: false, proofOfWork: false } })

    expect(host.started.map((args) => args.filter((arg) => /^(LIMITS|TRUSTED_PROXIES|POW_DIFFICULTY)=/.test(arg)).toSorted())).toEqual([
      ['LIMITS=off', 'POW_DIFFICULTY=1'],
      ['LIMITS=off', 'POW_DIFFICULTY=1'],
      ['LIMITS=on', 'POW_DIFFICULTY=1', 'TRUSTED_PROXIES=10.77.0.128/25'],
      ['LIMITS=off', 'POW_DIFFICULTY=0'],
    ])
  })

  it('starts the APIs from the mutants image, naming its mutants, only for a run that has any, so the production image never serves one', async () => {
    const host = recordingHost()
    const limits = { limits: true, proofOfWork: true } as const
    await startApis(host, 1, defaultDatabase, '0-11', 20, { postgres: 'direct' }, { defenses: limits, mutants: ['M12', 'M13'] })
    await startApis(host, 1, defaultDatabase, '0-11', 20, { postgres: 'direct' }, { defenses: limits })
    const [mutated, defended] = host.started

    expect(mutated).toContain(images.apiMutants)
    expect(mutated).toContain('MUTANTS=M12,M13')
    expect(mutated).toContain('TRUSTED_PROXIES=10.77.0.128/25')
    expect(defended).toContain(images.api)
    expect(defended?.some((arg) => arg.startsWith('MUTANTS='))).toBe(false)
  })

  it('puts the APIs in arrival order only for a run that asks for it, so every other run keeps the lottery', async () => {
    const host = recordingHost()
    const limits = { limits: true, proofOfWork: true } as const
    await startApis(host, 1, defaultDatabase, '0-11', 20, { postgres: 'direct' }, { defenses: limits, lineOrder: 'arrival' })
    await startApis(host, 1, defaultDatabase, '0-11', 20, { postgres: 'direct' }, { defenses: limits })
    const [arrival, lottery] = host.started

    expect(arrival).toContain('LINE_ORDER=arrival')
    expect(arrival).toContain(images.api)
    expect(lottery?.some((arg) => arg.startsWith('LINE_ORDER='))).toBe(false)
  })

  it('has the APIs log their event loop delay only in a traced run, so an untraced one runs them as before', async () => {
    const host = recordingHost()
    await startApis(host, 1, defaultDatabase, '0-11', 20, { postgres: 'direct' }, { traced: true })
    await startApis(host, 1, defaultDatabase, '0-11', 20, { postgres: 'direct' })
    const [traced, untraced] = host.started

    expect(traced).toContain('EVENT_LOOP_LOG=on')
    expect(untraced?.some((arg) => arg.startsWith('EVENT_LOOP_LOG='))).toBe(false)
  })

  it('hands the workers a sweep interval only when the run has one of its own', async () => {
    const host = recordingHost()
    await startWorkers(host, 1, 'szechuan_run_1', '0-11', { postgres: 'direct' }, 50)
    await startWorkers(host, 1, 'szechuan_run_1', '0-11')

    expect(host.started.map((args) => args.filter((arg) => arg.startsWith('SWEEP_TICK_MS=')))).toEqual([['SWEEP_TICK_MS=50'], []])
  })

  it("pins Redis's address in the APIs' and the workers' hosts file when a run has a Redis of its own, so a reconnect during a Redis restart never waits on Docker's DNS, and leaves the name to Docker otherwise", async () => {
    const host = recordingHost()
    await startApis(host, 2, 'szechuan_run_1', '0-11', 20, { postgres: 'direct', redisAddress: '172.30.0.3' })
    await startWorkers(host, 2, 'szechuan_run_1', '0-11', { postgres: 'direct', redisAddress: '172.30.0.3' })
    await startApis(host, 1, 'szechuan_run_1', '0-11')
    await startWorkers(host, 1, 'szechuan_run_1', '0-11')

    expect(host.started.map((args) => runOption(args, '--add-host'))).toEqual([
      'szechuan-lab-redis:172.30.0.3',
      'szechuan-lab-redis:172.30.0.3',
      'szechuan-lab-redis:172.30.0.3',
      'szechuan-lab-redis:172.30.0.3',
      undefined,
      undefined,
    ])
    expect(host.started.map((args) => args.find((arg) => arg.startsWith('REDIS_URL=')))).toEqual(Array(6).fill('REDIS_URL=redis://szechuan-lab-redis:6379'))
  })

  it("starts Toxiproxy as a system container with its API and its Postgres port on loopback, points its one proxy at the lab's Postgres, and says where it sits on the lab network", async () => {
    const toxiproxy = await aFakeToxiproxy({ 'GET /version': [200, '{"version": "2.12.0"}'] })
    const started: string[][] = []
    const answers: Record<string, string> = {
      'port szechuan-lab-toxiproxy 8474/tcp': `127.0.0.1:${String(toxiproxy.port)}\n`,
      'port szechuan-lab-toxiproxy 5432/tcp': '127.0.0.1:55432\n',
      'inspect --format {{(index .NetworkSettings.Networks "szechuan-lab").IPAddress}} szechuan-lab-toxiproxy': '172.30.0.3\n',
    }
    const host: Host = {
      local: true,
      docker: (args) => {
        if (args[0] === 'run') started.push([...args])
        return Promise.resolve(answers[args.join(' ')] ?? '')
      },
      logs: () => Promise.resolve(),
    }

    expect(await startToxiproxy(host, '0-11')).toEqual({
      api: toxiproxy.api,
      url: 'postgresql://szechuan:szechuan@127.0.0.1:55432/postgres',
      address: '172.30.0.3',
    })
    const [run = []] = started
    expect(run.filter((_, index) => run[index - 1] === '--publish')).toEqual(['127.0.0.1::8474', '127.0.0.1::5432'])
    expect(run).toContain('szechuan-lab.system')
    expect(runOption(run, '--cpuset-cpus')).toBe('0-11')
    expect(run.at(-1)).toBe(images.toxiproxy)
    expect(toxiproxy.calls).toEqual(['GET /version', 'POST /proxies {"name":"postgres","listen":"0.0.0.0:5432","upstream":"szechuan-lab-postgres:5432"}'])
  })

  it('starts the workers without colours, so their logs read as plain text', async () => {
    const host = recordingHost()
    await startApis(host, 1, defaultDatabase)
    await startWorkers(host, 1, defaultDatabase)

    expect(host.started.map((args) => args.filter((arg) => arg === 'NO_COLOR=1'))).toEqual([[], ['NO_COLOR=1']])
  })

  describe("a run's logs", () => {
    const since = '2026-11-07T19:21:00.000Z'
    const checkpoint = '2026-11-07T19:21:01.000000000Z 2026-11-07 19:21:01.000 UTC [27] LOG:  checkpoint starting: immediate force wait'
    const refusal =
      '2026-11-07T19:21:09.500000000Z 2026-11-07 19:21:09.500 UTC [54] ERROR:  new row for relation "reservations" violates check constraint "reservations_confirmed_before_expiry"'
    const failingRow = '2026-11-07T19:21:09.500000000Z 2026-11-07 19:21:09.500 UTC [54] DETAIL:  Failing row contains (7, account-a, confirmed).'
    const started = '2026-11-07T19:21:02.000000000Z [Nest] 1  - 11/07/2026, 7:21:02 PM     LOG [NestApplication] Nest application successfully started'
    const quiet = { tickFailures: [], settledDrops: [], sweeps: [], linesRead: 1 }

    function logging(logs: Record<string, string[]>): Host & { asked: string[] } {
      const asked: string[] = []
      return {
        local: true,
        asked,
        docker: () => Promise.resolve(''),
        logs: (container, onLine, from) => {
          asked.push(from === undefined ? container : `${container} since ${from}`)
          const lines = logs[container]
          if (lines === undefined) return Promise.reject(new Error(`No such container: ${container}`))
          lines.forEach((line) => {
            onLine(line)
          })
          return Promise.resolve()
        },
      }
    }

    it("reads every worker by its known name and Postgres from the run's start, so a missing worker fails only its own part, and keeps a refusal without its row and every checkpoint line", async () => {
      const host = logging({ 'szechuan-lab-worker-1': [started], 'szechuan-lab-postgres': [checkpoint, refusal, failingRow] })

      expect(await readRunLogs(host, 2, since)).toEqual({
        workers: { 'szechuan-lab-worker-1': quiet, 'szechuan-lab-worker-2': 'could not be read: Error: No such container: szechuan-lab-worker-2' },
        postgres: {
          refusedWrites: [{ at: '2026-11-07T19:21:09.500000000Z', relation: 'reservations', constraint: 'reservations_confirmed_before_expiry' }],
          checkpoints: [{ at: '2026-11-07T19:21:01.000000000Z', message: '2026-11-07 19:21:01.000 UTC [27] LOG:  checkpoint starting: immediate force wait' }],
          linesRead: 3,
        },
      })
      expect(host.asked).toEqual(['szechuan-lab-worker-1', 'szechuan-lab-worker-2', `szechuan-lab-postgres since ${since}`])
    })

    it('gives a container that logged nothing as 0 lines read, for the run to judge', async () => {
      const host = logging({ 'szechuan-lab-worker-1': [started], 'szechuan-lab-worker-2': [], 'szechuan-lab-postgres': [] })

      expect(await readRunLogs(host, 2, since)).toEqual({
        workers: { 'szechuan-lab-worker-1': quiet, 'szechuan-lab-worker-2': { tickFailures: [], settledDrops: [], sweeps: [], linesRead: 0 } },
        postgres: { refusedWrites: [], checkpoints: [], linesRead: 0 },
      })
    })

    it("reads each API's event loop delays by its known name, so a missing API fails only its own part", async () => {
      const delay =
        '2026-11-07T19:21:03.000000000Z [Nest] 1  - 11/07/2026, 7:21:03 PM     LOG [EventLoopDelayLog] event loop delay over 1000 ms past its 10 ms timer: p50 0.1 ms, p99 2.0 ms, max 4.3 ms'
      const host = logging({ 'szechuan-lab-api-1': [started, delay] })

      expect(await readLoopDelays(host, 2)).toEqual({
        'szechuan-lab-api-1': [{ at: '2026-11-07T19:21:03.000000000Z', p50Ms: 0.1, p99Ms: 2, maxMs: 4.3 }],
        'szechuan-lab-api-2': 'could not be read: Error: No such container: szechuan-lab-api-2',
      })
    })
  })

  it("gives the APIs the database connections a plan asks for, and 20 otherwise, so a change to the API's own default can't move a series", async () => {
    const host = recordingHost()
    await startApis(host, 1, defaultDatabase, seriesSplit.cpusets.system, 4)
    await startApis(host, 1, defaultDatabase)
    const poolSizes = host.started.map((args) => args.filter((arg) => arg.startsWith('DATABASE_POOL_SIZE=')))
    expect(poolSizes).toEqual([['DATABASE_POOL_SIZE=4'], ['DATABASE_POOL_SIZE=20']])
  })

  it('gives the generator the top vCPUs and the system the rest, four for the series and eight on request', () => {
    expect(seriesSplit).toEqual({ clientVcpus: [12, 13, 14, 15], cpusets: { system: '0-11', clients: '12,13,14,15', unpinned: '0-15' } })
    expect(cpuSplit(8)).toEqual({
      clientVcpus: [8, 9, 10, 11, 12, 13, 14, 15],
      cpusets: { system: '0-7', clients: '8,9,10,11,12,13,14,15', unpinned: '0-15' },
    })
  })
})
