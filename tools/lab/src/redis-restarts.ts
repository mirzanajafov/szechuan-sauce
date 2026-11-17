import { setTimeout as sleep } from 'node:timers/promises'
import type { Outage } from '@szechuan/invariants'
import type { TickFailure } from './container-logs.ts'
import type { Engine } from './engine.ts'
import { databaseClock, type Injection, labContainerNeverRestarted, offSchedule } from './injection.ts'
import type { AofRecord, AofSampler } from './samplers.ts'
import { allSucceeded } from './settle.ts'
import { containers, labAofSidecar } from './system.ts'

export const redisRestarts = ['redis-restarted', 'redis-killed', 'redis-tail-lost', 'redis-wiped'] as const
export type RedisRestart = (typeof redisRestarts)[number]

export const isRedisRestart = (fault: string): fault is RedisRestart => redisRestarts.some((restart) => restart === fault)

const lostMs = 1000
const pingEveryMs = 50
const pingTimeoutSeconds = 0.1
const infoTimeoutSeconds = 1
const answerWithinMs = 10_000
const aofCutShort = /short read while loading the AOF|Truncating the AOF/
const gracefulStops: readonly RedisRestart[] = ['redis-restarted', 'redis-wiped']
const shutdownWithinMs = 1000
const redisCommandTimeoutMs = 2000
const slotTasks = ['reconciling the slots of redis drops', 'moving drops along']
const roomTask = 'admitting buyers from the room'
const redisTaskTickMs: ReadonlyMap<string, number> = new Map([
  ['reconciling the slots of redis drops', 1000],
  ['moving drops along', 200],
  [roomTask, 100],
])

export function outageTasksOf(setup: { approach: string; admissionRate?: number }): string[] {
  return [...(setup.approach === 'redis' ? slotTasks : []), ...(setup.admissionRate === undefined ? [] : [roomTask])]
}
const redisClientErrors = ['Command timed out', 'Reached the max retries per request limit', 'Connection is closed.']

export interface TailCut {
  cutBackTo: number
  lostWindowMs: number
  firstLostWriteAt: number | null
  lostWritesMs: number | null
  sizeBefore: number
  target: number
  sizeAfter: number | null
}

export interface RedisOutage {
  stopScheduledAt: number
  stopSentAt: number | null
  stoppedAt: number | null
  startedAt: number | null
  answerSentAt: number | null
  answeredAt: number | null
  runIds: { before: string | null; after: string | null }
  addresses: { before: string | null; after: string | null }
  cut: TailCut | null
  emptied: boolean | null
  loadWarnings: string[] | null
}

export interface RedisInjected {
  fault: RedisRestart
  engine: Engine
  aof: AofSampler
}

export function cutTarget(records: readonly AofRecord[], killedAt: number): AofRecord | undefined {
  return records
    .filter(({ modifiedAt }) => modifiedAt <= killedAt - lostMs)
    .reduce<AofRecord | undefined>((newest, record) => (newest && newest.modifiedAt > record.modifiedAt ? newest : record), undefined)
}

const redisCli = (engine: Engine, timeoutSeconds: number, ...command: string[]) =>
  engine.exec(labAofSidecar.name, ['redis-cli', '-h', labAofSidecar.redis, '-t', String(timeoutSeconds), ...command])

async function inSidecar(engine: Engine, command: readonly string[]): Promise<string> {
  const { exitCode, output } = await engine.exec(labAofSidecar.name, command)
  if (exitCode !== 0) throw new Error(`${command.join(' ')} in ${labAofSidecar.name} exited with ${String(exitCode)}: ${output.trim()}`)
  return output
}

async function runIdOf(engine: Engine): Promise<string | null> {
  const { exitCode, output } = await redisCli(engine, infoTimeoutSeconds, 'INFO', 'server')
  return exitCode === 0 ? (/^run_id:(\w+)/m.exec(output)?.[1] ?? null) : null
}

const aofSize = async (engine: Engine) => Number((await inSidecar(engine, ['stat', '-c', '%s', labAofSidecar.file])).trim())

export function firstWriteAfter(records: readonly AofRecord[], cutBackTo: number): number | null {
  const later = records.map(({ modifiedAt }) => modifiedAt).filter((modifiedAt) => modifiedAt > cutBackTo)
  return later.length === 0 ? null : Math.min(...later)
}

async function cutTail(engine: Engine, aof: AofSampler, outage: RedisOutage): Promise<void> {
  const failure = aof.failure()
  if (failure !== undefined) throw new Error(`the AOF sidecar failed before the cut, so its last record may be stale: ${failure}`)
  const { records } = aof
  const { finishedAt } = await engine.inspect(containers.redis)
  const target = cutTarget(records, finishedAt)
  if (!target) throw new Error(`the AOF sidecar recorded no size of ${labAofSidecar.file} from before ${new Date(finishedAt - lostMs).toISOString()}`)
  const firstLostWriteAt = firstWriteAfter(records, target.modifiedAt)
  outage.cut = {
    cutBackTo: target.modifiedAt,
    lostWindowMs: finishedAt - target.modifiedAt,
    firstLostWriteAt,
    lostWritesMs: firstLostWriteAt === null ? null : finishedAt - firstLostWriteAt,
    sizeBefore: await aofSize(engine),
    target: target.size,
    sizeAfter: null,
  }
  await inSidecar(engine, ['truncate', '-s', String(target.size), labAofSidecar.file])
  outage.cut.sizeAfter = await aofSize(engine)
}

async function stopRedis({ fault, engine, aof }: RedisInjected, outage: RedisOutage): Promise<void> {
  if (fault === 'redis-restarted') return engine.restart(containers.redis)
  if (fault === 'redis-wiped') {
    await engine.stop(containers.redis)
    outage.emptied = (await inSidecar(engine, ['sh', '-c', 'find /data -mindepth 1 -delete && ls -A /data'])).trim() === ''
    return
  }
  await engine.kill(containers.redis)
  if (fault === 'redis-tail-lost') await cutTail(engine, aof, outage)
}

async function answered({ db, clock }: Injection, engine: Engine): Promise<{ sentAt: number; answeredAt: number } | null> {
  const deadline = clock.now() + answerWithinMs
  while (clock.now() < deadline) {
    const sentAt = await databaseClock(db)
    if ((await redisCli(engine, pingTimeoutSeconds, 'PING')).output.trim() === 'PONG') return { sentAt, answeredAt: await databaseClock(db) }
    await sleep(pingEveryMs)
  }
  return null
}

async function readBack(injection: Injection, engine: Engine, outage: RedisOutage): Promise<void> {
  const { finishedAt, startedAt, addresses } = await engine.inspect(containers.redis)
  outage.stoppedAt = finishedAt
  outage.startedAt = startedAt
  outage.addresses.after = addresses[0] ?? null
  const answer = await answered(injection, engine)
  outage.answerSentAt = answer?.sentAt ?? null
  outage.answeredAt = answer?.answeredAt ?? null
  outage.runIds.after = await runIdOf(engine)
  outage.loadWarnings = (await engine.logsSince(containers.redis, startedAt)).split('\n').filter((line) => aofCutShort.test(line))
}

export async function restartRedis(injection: Injection, injected: RedisInjected, outage: RedisOutage): Promise<void> {
  const { fault, engine } = injected
  outage.addresses.before = (await labContainerNeverRestarted(engine, containers.redis)).addresses[0] ?? null
  outage.runIds.before = await runIdOf(engine)
  await injection.clock.until(outage.stopScheduledAt)
  outage.stopSentAt = await databaseClock(injection.db)
  const stopping = stopRedis(injected, outage)
  const starting = stopping
    .then(
      () => (fault === 'redis-restarted' ? undefined : engine.start(containers.redis)),
      () => engine.start(containers.redis),
    )
    .then(() => readBack(injection, engine, outage))
  await allSucceeded([stopping, starting])
}

export const plannedOutage = (startsAt: number, afterStartMs: number): RedisOutage => ({
  stopScheduledAt: startsAt + afterStartMs,
  stopSentAt: null,
  stoppedAt: null,
  startedAt: null,
  answerSentAt: null,
  answeredAt: null,
  runIds: { before: null, after: null },
  addresses: { before: null, after: null },
  cut: null,
  emptied: null,
  loadWarnings: null,
})

function cutProblems({ sizeBefore, target, sizeAfter }: TailCut): string[] {
  return [
    ...(sizeAfter !== null && sizeAfter !== target ? [`the AOF was ${String(sizeAfter)} bytes after the cut, not ${String(target)}`] : []),
    ...(target >= sizeBefore ? [`the cut to ${String(target)} bytes kept all ${String(sizeBefore)} bytes of the AOF`] : []),
  ]
}

const downSince = (fault: RedisRestart, { stopSentAt, stoppedAt }: RedisOutage) => (gracefulStops.includes(fault) ? stopSentAt : stoppedAt)

export const shutdownMsOf = ({ stopSentAt, stoppedAt }: RedisOutage) => (stopSentAt === null || stoppedAt === null ? null : stoppedAt - stopSentAt)

function exitProblems(fault: RedisRestart, { stopSentAt, stoppedAt }: RedisOutage): string[] {
  if (stopSentAt === null) return []
  if (stoppedAt === null) return ['Docker reported no exit of Redis after the stop was sent']
  const iso = (at: number) => new Date(at).toISOString()
  if (stoppedAt < stopSentAt)
    return [`Redis last exited at ${iso(stoppedAt)}, before the stop was sent at ${iso(stopSentAt)}, so nothing shows the stop ended it`]
  const shutdownMs = stoppedAt - stopSentAt
  if (!gracefulStops.includes(fault) || shutdownMs <= shutdownWithinMs) return []
  return [`Redis took ${shutdownMs.toFixed(0)} ms to exit after the stop was sent, more than the ${String(shutdownWithinMs)} ms a graceful stop may take`]
}

export function outageProblems(fault: RedisRestart, outage: RedisOutage): string[] {
  const { stopScheduledAt, stopSentAt, startedAt, answeredAt, runIds, addresses, cut, emptied, loadWarnings } = outage
  return [
    ...offSchedule('stop', containers.redis, stopScheduledAt, downSince(fault, outage)),
    ...exitProblems(fault, outage),
    ...(startedAt !== null && answeredAt === null ? [`Redis didn't answer within ${String(answerWithinMs / 1000)} s of its start`] : []),
    ...(stopSentAt !== null && runIds.before === null ? ["Redis's run id couldn't be read before the stop, so nothing can show a new process came back"] : []),
    ...(answeredAt !== null && runIds.after === null ? ["Redis's run id couldn't be read after it answered, so nothing shows a new process came back"] : []),
    ...(runIds.after !== null && runIds.after === runIds.before ? [`Redis kept its run id ${runIds.after}, so it never restarted`] : []),
    ...(stopSentAt !== null && addresses.before === null ? ['Docker gave Redis no address before the stop'] : []),
    ...(startedAt !== null && addresses.before !== null && addresses.after === null ? ['Docker gave Redis no address after its start'] : []),
    ...(addresses.after !== null && addresses.after !== addresses.before
      ? [`Redis came back at ${addresses.after}, not at ${String(addresses.before)}, where the APIs, the workers and the samplers reach it`]
      : []),
    ...(cut ? cutProblems(cut) : []),
    ...(emptied === false ? ["the data directory wasn't empty when Redis started again"] : []),
    ...(loadWarnings ?? []).map((line) => `Redis loaded the cut AOF short of a whole command: ${line.trim()}`),
  ]
}

export function outagesOf(fault: RedisRestart, outage: RedisOutage): Outage[] {
  const down = downSince(fault, outage)
  const { answerSentAt, answeredAt, cut } = outage
  if (down === null || answerSentAt === null || answeredAt === null) return []
  return [{ downSince: down, answerSentAt, answeredAt, lostSince: cut?.cutBackTo ?? null }]
}

export function excusedByOutage(outage: RedisOutage | null, failures: readonly TickFailure[], tasks: readonly string[]): TickFailure[] {
  const from = outage?.stopSentAt ?? null
  const answeredAt = outage?.answeredAt ?? null
  if (from === null || answeredAt === null) return []
  const until = answeredAt + 2 * redisCommandTimeoutMs
  return failures.filter(({ task, failure, at, recoveredAt }) => {
    const tickMs = tasks.includes(task) ? redisTaskTickMs.get(task) : undefined
    if (tickMs === undefined || recoveredAt === null || !redisClientErrors.some((error) => failure.includes(error))) return false
    const failedAt = Date.parse(at)
    return failedAt >= from && failedAt <= until && Date.parse(recoveredAt) <= until + tickMs
  })
}
