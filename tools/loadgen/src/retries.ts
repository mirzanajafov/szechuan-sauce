import type { PurchaseAnswer } from '@szechuan/contracts'
import { now } from './clock.ts'
import { fields } from './json.ts'
import type { Random } from './random.ts'
import type { RequestRecord } from './records.ts'

export const maxRetries = 6
const longestBackoffMs = 8000

export function retryable(answer: PurchaseAnswer | undefined): answer is Extract<PurchaseAnswer, { outcome: 'busy' | 'rate_limited' }> | undefined {
  return answer === undefined || answer.outcome === 'busy' || answer.outcome === 'rate_limited'
}

export function retryAt(random: Random, failures: number, retryAfterMs = 0, from = now()): number {
  return from + Math.max(random.between(0, Math.min(longestBackoffMs, 500 * 2 ** (failures - 1))), retryAfterMs)
}

export function transient(record: RequestRecord): boolean {
  return record.delivery !== 'answered' || record.status === 429 || (record.status ?? 0) >= 500
}

export function retryAfterOf(body: unknown): number | undefined {
  const answer = fields(body)
  return (answer?.outcome === 'busy' || answer?.outcome === 'rate_limited') && typeof answer.retryAfterMs === 'number' ? answer.retryAfterMs : undefined
}

export async function untilAnswered<T>(
  random: Random,
  firstAt: number,
  ask: (at: number) => Promise<RequestRecord>,
  read: (body: unknown) => T | undefined,
  retries: (record: RequestRecord) => boolean = transient,
): Promise<{ value: T; record: RequestRecord } | undefined> {
  let at = firstAt
  for (let failures = 1; ; failures += 1) {
    const record = await ask(at)
    const value = read(record.answer)
    if (value !== undefined) return { value, record }
    if (!retries(record) || failures > maxRetries) return undefined
    at = retryAt(random, failures, retryAfterOf(record.answer), record.endedAt)
  }
}
