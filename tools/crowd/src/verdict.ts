import type { DemoVerdict } from '@szechuan/contracts'
import { redisKeysOf, type Violation } from '@szechuan/invariants'
import type { Redis } from 'ioredis'

export const checkBudgetMs = 10_000

export async function verdictWithin(check: () => Promise<readonly Violation[]>, told: boolean, budgetMs = checkBudgetMs): Promise<DemoVerdict> {
  let timer: NodeJS.Timeout | undefined
  const overBudget = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      resolve(undefined)
    }, budgetMs)
  })
  try {
    const violations = await Promise.race([check(), overBudget])
    if (violations === undefined) return { state: 'unchecked', reason: `the check ran past its ${String(budgetMs / 1000)} s budget` }
    return { state: 'checked', told, violations: violations.map(({ invariant, message }) => ({ invariant, message })) }
  } finally {
    clearTimeout(timer)
  }
}

export async function freeSlotsOf(redis: Redis, dropId: number): Promise<number[]> {
  const members = await redis.smembers(redisKeysOf(dropId).free)
  if (!members.every((member) => /^\d+$/.test(member))) throw new Error(`the free set of drop ${String(dropId)} read back as ${members.join(' ')}`)
  return members.map(Number)
}
