import { Redis } from 'ioredis'
import { slotKeys } from '../../src/slots/drop-slots.ts'
import { testRedisUrl } from './builders.ts'

export async function loadSlots(redis: Redis, dropId: number, slots: readonly number[]): Promise<void> {
  const keys = slotKeys(dropId)
  await redis
    .multi()
    .sadd(keys.free, ...slots)
    .set(keys.ready, '1')
    .exec()
}

export function slotsUpTo(stock: number): number[] {
  return Array.from({ length: stock }, (_, index) => index + 1)
}

export async function freeSlots(redis: Redis, dropId: number): Promise<number[]> {
  return (await redis.smembers(slotKeys(dropId).free)).map(Number).sort((a, b) => a - b)
}

export async function pendingSlots(redis: Redis, dropId: number): Promise<number[]> {
  return (await redis.zrange(slotKeys(dropId).pending, '0', '-1')).map(Number).sort((a, b) => a - b)
}

export async function slotsAtTheEnd(redis: Redis, dropId: number) {
  return { freeSlots: await freeSlots(redis, dropId), samples: [], faults: false }
}

export async function forgetDrops(dropIds: readonly number[]): Promise<void> {
  if (dropIds.length === 0) return
  const redis = new Redis(testRedisUrl)
  try {
    await redis.unlink(...dropIds.flatMap((dropId) => Object.values(slotKeys(dropId))))
  } finally {
    await redis.quit()
  }
}
