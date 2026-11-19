import { setTimeout as delay } from 'node:timers/promises'
import { demoKeys } from '@szechuan/contracts'
import { parseSlotSample, type SlotSample, type SlotSampling, slotSampleEveryMs, slotSampleScript } from '@szechuan/invariants'
import { Redis } from 'ioredis'
import type pg from 'pg'
import { onTestFinished } from 'vitest'
import { roomKeys } from '../../src/room/line-scripts.ts'
import { readyStamp, type SlotDrop, slotKeys } from '../../src/slots/drop-slots.ts'
import { testRedisUrl } from './builders.ts'

export async function slotDrop(pool: pg.Pool, dropId: number): Promise<SlotDrop> {
  const { rows } = await pool.query<{ created_at: Date }>('SELECT created_at FROM drops WHERE id = $1', [dropId])
  const [drop] = rows
  if (!drop) throw new Error(`drop ${String(dropId)} does not exist`)
  return { id: dropId, createdAt: drop.created_at }
}

export async function loadSlots(pool: pg.Pool, redis: Redis, dropId: number, slots: readonly number[]): Promise<void> {
  const keys = slotKeys(dropId)
  const stamp = readyStamp(await slotDrop(pool, dropId))
  await redis
    .multi()
    .sadd(keys.free, ...slots)
    .set(keys.ready, stamp)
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

export async function slotsAtTheEnd(redis: Redis, dropId: number, sampling: SlotSampling | null) {
  return { freeSlots: await freeSlots(redis, dropId), sampling, faults: false, outages: [] }
}

interface SlotSampler {
  stop(): Promise<SlotSampling>
}

export function sampleSlots(redis: Redis, dropId: number): SlotSampler {
  const samples: SlotSample[] = []
  const { free, pending } = slotKeys(dropId)
  const stopped = new AbortController()
  onTestFinished(() => {
    stopped.abort()
  })
  const loop = (async () => {
    for (let due = Date.now(); !stopped.signal.aborted; due += slotSampleEveryMs) {
      samples.push(parseSlotSample(await redis.eval(slotSampleScript, 2, free, pending)))
      await delay(Math.max(0, due + slotSampleEveryMs - Date.now()))
    }
  })().catch((error: unknown) => error)
  return {
    async stop() {
      stopped.abort()
      const failure = await loop
      if (failure) throw new Error('sampling the slots failed', { cause: failure })
      if (samples.length === 0) throw new Error('the slot sampler took no sample')
      const times = samples.map((sample) => sample.at)
      return { from: Math.min(...times), to: Math.max(...times), samples }
    },
  }
}

export async function forgetDrops(dropIds: readonly number[]): Promise<void> {
  if (dropIds.length === 0) return
  const redis = new Redis(testRedisUrl)
  try {
    await redis.unlink(
      ...dropIds.flatMap((dropId) => [...Object.values(slotKeys(dropId)), ...Object.values(demoKeys(dropId)), ...Object.values(roomKeys(dropId))]),
    )
  } finally {
    await redis.quit()
  }
}
