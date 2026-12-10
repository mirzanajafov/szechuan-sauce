import type {
  Approach,
  CrowdVerdict,
  DemoChoice,
  DemoCrowd,
  DemoCurrent,
  DemoDrop,
  DemoLine,
  DemoLive,
  DemoStartAnswer,
  DemoTold,
  DemoVerdict,
  DemoViolation,
  DropStatus,
} from './index.ts'
import { fields, oneOf } from './json.ts'

const approachSet: Record<Approach, true> = { naive: true, update: true, for_update: true, optimistic: true, redis: true, queue: true }

const dropStatusSet: Record<DropStatus, true> = { scheduled: true, open: true, selling: true, sold_out: true, ended: true, settled: true }

const toldSet: Record<DemoTold, true> = { checked: true, 'none sent': true, unknown: true }

export const isApproach = (value: unknown): value is Approach => typeof value === 'string' && Object.hasOwn(approachSet, value)

export const isDropStatus = (value: unknown): value is DropStatus => typeof value === 'string' && Object.hasOwn(dropStatusSet, value)

export const approaches: readonly Approach[] = Object.keys(approachSet).filter(isApproach)

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

export function choiceOf(value: unknown): DemoChoice | undefined {
  const { approach, room } = fields(value) ?? {}
  return isApproach(approach) && typeof room === 'boolean' ? { approach, room } : undefined
}

export function liveOf(value: unknown): DemoLive | undefined {
  const { dropId, status, sellable, held, confirmed, oversold, line } = fields(value) ?? {}
  const parsedLine = line === null ? null : lineOf(line)
  if (!isCount(dropId) || !isDropStatus(status) || !isCount(sellable) || !isCount(held) || !isCount(confirmed) || !isCount(oversold)) return undefined
  return parsedLine === undefined ? undefined : { dropId, status, sellable, held, confirmed, oversold, line: parsedLine }
}

export function crowdVerdictOf(value: unknown): CrowdVerdict | undefined {
  const { state, told, violations, reason } = fields(value) ?? {}
  if (state === 'unchecked') return typeof reason === 'string' ? { state, reason } : undefined
  if (state !== 'checked' || !oneOf(toldSet, told) || !Array.isArray(violations)) return undefined
  const read = violations.map(violationOf)
  return read.every((violation) => violation !== undefined) ? { state, told, violations: read } : undefined
}

const isShare = (value: unknown): value is number => typeof value === 'number' && value >= 0 && value <= 1

const isMilliseconds = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0

export function crowdOf(value: unknown): DemoCrowd | undefined {
  const { buyers, winners, holdP99Ms, earlierLoserShare } = fields(value) ?? {}
  if (!isCount(buyers) || !isCount(winners)) return undefined
  if (!(holdP99Ms === null || isMilliseconds(holdP99Ms)) || !(earlierLoserShare === null || isShare(earlierLoserShare))) return undefined
  return { buyers, winners, holdP99Ms, earlierLoserShare }
}

export function currentOf(value: unknown): DemoCurrent | undefined {
  const { drop, live, verdict, crowd } = fields(value) ?? {}
  const parsedDrop = dropOf(drop)
  const parsedLive = live === null ? null : liveOf(live)
  const parsedVerdict = verdictOf(verdict)
  const parsedCrowd = crowd === null ? null : crowdOf(crowd)
  if (!parsedDrop || parsedLive === undefined || !parsedVerdict || parsedCrowd === undefined) return undefined
  return { drop: parsedDrop, live: parsedLive, verdict: parsedVerdict, crowd: parsedCrowd }
}

export function startAnswerOf(value: unknown): DemoStartAnswer | undefined {
  const { outcome, drop, retryAfterMs } = fields(value) ?? {}
  if (outcome === 'started' || outcome === 'running') {
    const parsed = dropOf(drop)
    return parsed && { outcome, drop: parsed }
  }
  return (outcome === 'cooling_down' || outcome === 'rate_limited' || outcome === 'busy') && isCount(retryAfterMs) ? { outcome, retryAfterMs } : undefined
}

function dropOf(value: unknown): DemoDrop | undefined {
  const { id, approach, room, stock, status, startsAt, endsAt } = fields(value) ?? {}
  if (!isCount(id) || !isApproach(approach) || typeof room !== 'boolean' || !isCount(stock) || !isDropStatus(status)) return undefined
  return typeof startsAt === 'string' && typeof endsAt === 'string' ? { id, approach, room, stock, status, startsAt, endsAt } : undefined
}

function lineOf(value: unknown): DemoLine | undefined {
  const { waiting, admitted } = fields(value) ?? {}
  return isCount(waiting) && isCount(admitted) ? { waiting, admitted } : undefined
}

function verdictOf(value: unknown): DemoVerdict | undefined {
  const { state } = fields(value) ?? {}
  return state === 'pending' || state === 'missing' ? { state } : crowdVerdictOf(value)
}

function violationOf(value: unknown): DemoViolation | undefined {
  const { invariant, message } = fields(value) ?? {}
  return typeof invariant === 'string' && typeof message === 'string' ? { invariant, message } : undefined
}
