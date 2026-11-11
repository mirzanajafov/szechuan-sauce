import { withClient } from '@szechuan/db'
import type { Outage } from '@szechuan/invariants'
import { callTimeoutMs, type Engine } from './engine.ts'
import { landingLimitMs, offSchedule, restartedByDocker, type RunDrop, vmClock } from './injection.ts'
import { type Downtime, injectKill, type Kill, kills, killsOf } from './kills.ts'
import {
  isRedisRestart,
  outageProblems,
  outagesOf,
  plannedOutage,
  type RedisInjected,
  type RedisOutage,
  redisRestarts,
  restartRedis,
} from './redis-restarts.ts'
import type { DropPlan, LabApproach, Run } from './runs.ts'
import { plannedSlowdown, type Slowdown, slowdownProblems, slowLink } from './slow-link.ts'
import { type ContainerState, containers } from './system.ts'
import type { Timed } from './timed.ts'
import type { Link } from './toxiproxy.ts'

export const faults = [...kills, 'postgres-slowed', ...redisRestarts] as const
export type Fault = (typeof faults)[number]
export type Injected = { fault: Kill; engine: Engine } | { fault: 'postgres-slowed'; link: Link } | RedisInjected

export interface FaultLog {
  fault: Fault
  clockOffsetMs: number | null
  downtimes: Downtime[]
  slowdown: Slowdown | null
  outage: RedisOutage | null
  failure: string | null
}

export async function inject(admin: string, drop: RunDrop, injected: Injected, approach: LabApproach): Promise<FaultLog> {
  const log: FaultLog = { fault: injected.fault, clockOffsetMs: null, downtimes: [], slowdown: null, outage: null, failure: null }
  try {
    await withClient(admin, async (db) => {
      const injection = { db, admin, drop, clock: await vmClock(db) }
      log.clockOffsetMs = injection.clock.offsetMs
      if (injected.fault === 'postgres-slowed') {
        log.slowdown = plannedSlowdown(drop.startsAt)
        await slowLink(injection, injected.link, log.slowdown)
      } else if ('aof' in injected) {
        log.outage = plannedOutage(drop.startsAt)
        await restartRedis(injection, injected, log.outage)
      } else {
        for (const kill of killsOf(injected.fault, approach)) await injectKill({ ...injection, engine: injected.engine }, kill, log.downtimes)
      }
    })
  } catch (error) {
    log.failure = String(error)
  }
  return log
}

export function faultProblems({ fault, downtimes, slowdown, outage, failure }: FaultLog): string[] {
  return [
    ...(failure === null ? [] : [`the fault injector failed: ${failure}`]),
    ...downtimes.flatMap((downtime) => [
      ...offSchedule('kill', downtime.container, downtime.killScheduledAt, downtime.killedAt),
      ...offSchedule('start', downtime.container, downtime.startScheduledAt, downtime.startedAt),
    ]),
    ...(slowdown ? slowdownProblems(slowdown) : []),
    ...(outage && isRedisRestart(fault) ? outageProblems(fault, outage) : []),
  ]
}

function faultsLanded({ downtimes, outage }: FaultLog): boolean {
  return downtimes.some((downtime) => downtime.killedAt !== null) || (outage !== null && outage.stoppedAt !== null)
}

export function faultsForCheck(log: FaultLog | undefined): { faults: boolean; outages: Outage[] } {
  if (!log) return { faults: false, outages: [] }
  const { fault, outage } = log
  return { faults: faultsLanded(log), outages: outage && isRedisRestart(fault) ? outagesOf(fault, outage) : [] }
}

function startedByInjector(log: FaultLog | undefined, { name, startedAt }: ContainerState): boolean {
  const byTheCall = (scheduledAt: number) => startedAt >= scheduledAt - landingLimitMs && startedAt <= scheduledAt + callTimeoutMs
  const outage = log?.outage
  if (outage && name === containers.redis) return outage.startedAt === null ? byTheCall(outage.stopScheduledAt) : outage.startedAt === startedAt
  return (log?.downtimes ?? []).some(
    (downtime) => downtime.container === name && (downtime.startedAt === null ? byTheCall(downtime.startScheduledAt) : downtime.startedAt === startedAt),
  )
}

export function unexplainedStarts(states: readonly ContainerState[], since: number, log: FaultLog | undefined): string[] {
  return states.flatMap((state) => {
    if (state.restartCount > 0) return [restartedByDocker(state.name, state.restartCount)]
    if (state.startedAt <= since || startedByInjector(log, state)) return []
    return [`${state.name} started at ${new Date(state.startedAt).toISOString()}, during the run and not by the fault injector`]
  })
}

function spanning(startedAt: number, endedAt: number | null): Timed | null {
  return endedAt === null ? null : { startedAt, endedAt }
}

export function faultWindow(plan: DropPlan, { faultLog, startsAt }: Pick<Run, 'faultLog' | 'startsAt'>): Timed | null {
  if (plan.fault === undefined) {
    if (!plan.proxied) return null
    const { slowed, restored } = plannedSlowdown(startsAt)
    return { startedAt: slowed.scheduledAt, endedAt: restored.scheduledAt }
  }
  if (!faultLog) return null
  const { downtimes, slowdown, outage } = faultLog
  if (slowdown) return spanning(slowdown.slowed.scheduledAt, slowdown.restored.answeredAt)
  if (outage) return spanning(outage.stopScheduledAt, outage.answeredAt)
  const started = downtimes.flatMap(({ startedAt }) => (startedAt === null ? [] : [startedAt]))
  if (downtimes.length === 0 || started.length < downtimes.length) return null
  return { startedAt: Math.min(...downtimes.map(({ killScheduledAt }) => killScheduledAt)), endedAt: Math.max(...started) }
}
