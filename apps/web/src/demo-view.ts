import type { Approach, DemoCurrent, DemoDrop, DemoLine, DemoLive, DemoStartAnswer, DemoVerdict, DemoViolation, DropStatus } from '@szechuan/contracts'

export type DemoView = { state: 'unavailable' } | { state: 'none' } | { state: 'drop'; current: DemoCurrent }

export interface DemoChoice {
  approach: Approach
  room: boolean
}

const approaches: Record<Approach, true> = { naive: true, update: true, for_update: true, optimistic: true, redis: true, queue: true }

const dropStatuses: Record<DropStatus, true> = { scheduled: true, open: true, selling: true, sold_out: true, ended: true, settled: true }

export const isApproach = (value: unknown): value is Approach => typeof value === 'string' && Object.hasOwn(approaches, value)

const isDropStatus = (value: unknown): value is DropStatus => typeof value === 'string' && Object.hasOwn(dropStatuses, value)

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

function fields(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? Object.fromEntries(Object.entries(value)) : undefined
}

export function choiceOf(value: unknown): DemoChoice | undefined {
  const { approach, room } = fields(value) ?? {}
  return isApproach(approach) && typeof room === 'boolean' ? { approach, room } : undefined
}

export function viewOf(value: unknown): DemoView | undefined {
  const { state, current } = fields(value) ?? {}
  if (state === 'unavailable' || state === 'none') return { state }
  const parsed = state === 'drop' ? currentOf(current) : undefined
  return parsed && { state: 'drop', current: parsed }
}

export function currentOf(value: unknown): DemoCurrent | undefined {
  const { drop, live, verdict } = fields(value) ?? {}
  const parsedDrop = dropOf(drop)
  const parsedLive = live === null ? null : liveOf(live)
  const parsedVerdict = verdictOf(verdict)
  return parsedDrop && parsedLive !== undefined && parsedVerdict ? { drop: parsedDrop, live: parsedLive, verdict: parsedVerdict } : undefined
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

function liveOf(value: unknown): DemoLive | undefined {
  const { dropId, status, sellable, held, confirmed, oversold, line } = fields(value) ?? {}
  const parsedLine = line === null ? null : lineOf(line)
  if (!isCount(dropId) || !isDropStatus(status) || !isCount(sellable) || !isCount(held) || !isCount(confirmed) || !isCount(oversold)) return undefined
  return parsedLine === undefined ? undefined : { dropId, status, sellable, held, confirmed, oversold, line: parsedLine }
}

function lineOf(value: unknown): DemoLine | undefined {
  const { waiting, admitted } = fields(value) ?? {}
  return isCount(waiting) && isCount(admitted) ? { waiting, admitted } : undefined
}

function verdictOf(value: unknown): DemoVerdict | undefined {
  const { state, violations } = fields(value) ?? {}
  if (state === 'pending') return { state }
  if (state !== 'checked' || !Array.isArray(violations)) return undefined
  const read = violations.map(violationOf)
  return read.every((violation) => violation !== undefined) ? { state, violations: read } : undefined
}

function violationOf(value: unknown): DemoViolation | undefined {
  const { invariant, message } = fields(value) ?? {}
  return typeof invariant === 'string' && typeof message === 'string' ? { invariant, message } : undefined
}
