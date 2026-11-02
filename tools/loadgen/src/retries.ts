import { now } from './clock.ts'
import type { Random } from './random.ts'

export const maxRetries = 6
const longestBackoffMs = 8000

export function retryAt(random: Random, failures: number, retryAfterMs = 0): number {
  return Math.max(now() + random.between(0, Math.min(longestBackoffMs, 500 * 2 ** (failures - 1))), now() + retryAfterMs)
}
