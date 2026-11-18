import { withClient } from '@szechuan/db'
import type { Outage } from '@szechuan/invariants'
import { callTimeoutMs } from './engine.ts'
import { faultTimesMs, landingLimitMs, onlyTimeMs, restartedByDocker, type RunDrop, vmClock } from './injection.ts'
import { type Downtime, injectKill, type KillInjected, kills, killsOf, landingProblems, probeStartsAfterMs, servedAgain, servingProblems } from './kills.ts'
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
import { type Phases, phasesAround } from './metrics.ts'
import { humansOf } from './metrics.ts'
import { admissionTimes, landedAt, type RoomRecovery, roomRecovery } from './room-recovery.ts'
import type { DropPlan, LabApproach, Plan, Run } from './runs.ts'
import { plannedSlowdown, type Slowdown, slowdownProblems, slowLink } from './slow-link.ts'
import { type ContainerState, containers } from './system.ts'
import type { Timed } from './timed.ts'
import type { Link } from './toxiproxy.ts'

export const faults = [...kills, 'postgres-slowed', ...redisRestarts] as const
export type Fault = (typeof faults)[number]
export type Injected = KillInjected | { fault: 'postgres-slowed'; link: Link } | RedisInjected

export interface FaultLog {
  fault: Fault
  clockOffsetMs: number | null
  downtimes: Downtime[]
  slowdown: Slowdown | null
  outage: RedisOutage | null
  failure: string | null
}

export async function inject(admin: string, drop: RunDrop, injected: Injected, approach: LabApproach, drawnMs?: readonly number[]): Promise<FaultLog> {
  const log: FaultLog = { fault: injected.fault, clockOffsetMs: null, downtimes: [], slowdown: null, outage: null, failure: null }
  const timesMs = faultTimesMs(injected.fault, drawnMs)
  try {
    await withClient(admin, async (db) => {
      const injection = { db, admin, drop, clock: await vmClock(db) }
      log.clockOffsetMs = injection.clock.offsetMs
      if (injected.fault === 'postgres-slowed') {
        log.slowdown = plannedSlowdown(drop.startsAt, onlyTimeMs(timesMs))
        await slowLink(injection, injected.link, log.slowdown)
      } else if ('aof' in injected) {
        log.outage = plannedOutage(drop.startsAt, onlyTimeMs(timesMs))
        await restartRedis(injection, injected, log.outage)
      } else {
        const probing = injection.clock.until(drop.startsAt + probeStartsAfterMs(timesMs)).then(() => injected.startHealth())
        try {
          for (const kill of killsOf(injected.fault, approach, timesMs))
            await injectKill({ ...injection, engine: injected.engine, watched: injected.watched }, kill, log.downtimes)
        } finally {
          await servedAgain(injection, await probing, log.downtimes)
        }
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
    ...downtimes.flatMap((downtime) => [...landingProblems(downtime), ...servingProblems(downtime)]),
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

function spanning(startedAt: number | null, endedAt: number | null): Timed | null {
  return startedAt === null || endedAt === null ? null : { startedAt, endedAt }
}

function allLanded(times: readonly (number | null)[]): number[] | null {
  const landed = times.filter((time) => time !== null)
  return times.length > 0 && landed.length === times.length ? landed : null
}

function killSpan(downtimes: readonly Downtime[], startOf: (downtime: Downtime) => number | null): Timed | null {
  const started = allLanded(downtimes.map(startOf))
  const served = allLanded(downtimes.map(({ servedAt }) => servedAt))
  return started && served ? { startedAt: Math.min(...started), endedAt: Math.max(...served) } : null
}

type PhasedRun = Pick<Run, 'faultLog' | 'startsAt' | 'records' | 'endedAt'>

function roomRecoveryOf(plan: DropPlan, { faultLog, records, endedAt }: PhasedRun): RoomRecovery | undefined {
  if (plan.admissionRate === undefined || plan.fault === undefined || plan.fault === 'postgres-slowed' || !faultLog) return undefined
  const landed = landedAt(faultLog)
  return landed === null ? undefined : roomRecovery(admissionTimes(humansOf(records)), landed, endedAt)
}

export function phaseWindow(plan: DropPlan, run: PhasedRun): Timed | null {
  const { faultLog, startsAt } = run
  if (plan.fault === 'postgres-slowed' || (plan.fault === undefined && plan.proxied)) {
    const { slowed, restored } = plannedSlowdown(startsAt, onlyTimeMs(faultTimesMs('postgres-slowed', plan.faultAtMs)))
    return { startedAt: slowed.scheduledAt, endedAt: restored.scheduledAt }
  }
  if (plan.fault === undefined || !faultLog) return null
  const recovery = roomRecoveryOf(plan, run)
  if (recovery) return { startedAt: recovery.landedAt, endedAt: recovery.landedAt + recovery.untilAdmissionMs }
  const { downtimes, outage } = faultLog
  return outage ? spanning(outage.stopScheduledAt, outage.answeredAt) : killSpan(downtimes, ({ killScheduledAt }) => killScheduledAt)
}

export function faultPhases(plan: Plan, run: PhasedRun): { faultWindow: Timed; phases: Phases; roomRecovery?: RoomRecovery } | null {
  if (plan.kind !== 'drop') return null
  const faultWindow = phaseWindow(plan, run)
  const recovery = roomRecoveryOf(plan, run)
  return faultWindow && { faultWindow, phases: phasesAround(run.records, faultWindow), ...(recovery && { roomRecovery: recovery }) }
}

export function landedWindow({ downtimes, slowdown, outage }: FaultLog): Timed | null {
  if (slowdown) return spanning(slowdown.slowed.answeredAt, slowdown.restored.answeredAt)
  if (outage) return spanning(outage.stoppedAt, outage.answeredAt)
  return killSpan(downtimes, ({ killedAt }) => killedAt)
}
