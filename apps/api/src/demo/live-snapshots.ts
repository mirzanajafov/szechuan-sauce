import { Injectable } from '@nestjs/common'
import type { DemoLine, DemoLive, DemoVerdict, DemoViolation } from '@szechuan/contracts'
import { Redis } from 'ioredis'
import { isDropStatus } from '../drops/drop-status.ts'

export const liveChannel = 'demo:live'
const keptForSeconds = 24 * 60 * 60

export function demoKeys(dropId: number) {
  const drop = `demo:${String(dropId)}`
  return { live: `${drop}:live`, verdict: `${drop}:verdict` }
}

export interface DemoReadings {
  live: DemoLive | null
  verdict: DemoVerdict
}

@Injectable()
export class LiveSnapshots {
  constructor(private readonly redis: Redis) {}

  async save(live: DemoLive): Promise<void> {
    const message = JSON.stringify(live)
    await this.redis.set(demoKeys(live.dropId).live, message, 'EX', keptForSeconds)
    await this.redis.publish(liveChannel, message)
  }

  async read(dropId: number): Promise<DemoReadings> {
    const keys = demoKeys(dropId)
    const [live, verdict] = await this.redis.mget(keys.live, keys.verdict)
    return {
      live: live == null ? null : parsed(keys.live, live, liveOf),
      verdict: verdict == null ? { state: 'pending' } : { state: 'checked', violations: parsed(keys.verdict, verdict, violationsOf) },
    }
  }
}

function parsed<T>(key: string, text: string, read: (value: unknown) => T | undefined): T {
  const value = read(JSON.parse(text))
  if (value === undefined) throw new Error(`${key} holds ${text}, which is not what the demo writes there`)
  return value
}

function fields(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? Object.fromEntries(Object.entries(value)) : undefined
}

const isCount = (value: unknown): value is number => Number.isSafeInteger(value)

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

function violationsOf(value: unknown): DemoViolation[] | undefined {
  const { violations } = fields(value) ?? {}
  if (!Array.isArray(violations)) return undefined
  const read = violations.map(violationOf)
  return read.every((violation) => violation !== undefined) ? read : undefined
}

function violationOf(value: unknown): DemoViolation | undefined {
  const { invariant, message } = fields(value) ?? {}
  return typeof invariant === 'string' && typeof message === 'string' ? { invariant, message } : undefined
}
