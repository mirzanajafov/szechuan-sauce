import type { PurchaseAnswer } from '@szechuan/contracts'
import { now } from './clock.ts'
import type { Random } from './random.ts'

export const maxRetries = 6
const longestBackoffMs = 8000

export function retryable(answer: PurchaseAnswer | undefined): answer is Extract<PurchaseAnswer, { outcome: 'busy' | 'rate_limited' }> | undefined {
  return answer === undefined || answer.outcome === 'busy' || answer.outcome === 'rate_limited'
}

export function retryAt(random: Random, failures: number, retryAfterMs = 0, from = now()): number {
  return from + Math.max(random.between(0, Math.min(longestBackoffMs, 500 * 2 ** (failures - 1))), retryAfterMs)
}
