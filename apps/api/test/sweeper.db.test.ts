import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { Logger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { checkRun, createChangeSlot, dropChangeSlot } from '@szechuan/invariants'
import { Redis } from 'ioredis'
import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { Approach } from '../src/drops/drop-status.ts'
import { DropsRepository } from '../src/drops/drops.repository.ts'
import { ExpirySweeper, sweepBatch } from '../src/reservations/expiry-sweeper.ts'
import { Releases } from '../src/reservations/releases.ts'
import { ReservationsRepository } from '../src/reservations/reservations.repository.ts'
import { startWorker } from './support/apps.ts'
import { aDrop } from './support/builders.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'
import { aBuyer, availableIn, insertBuyers, insertHold, insertOrderPastItsHold, insertPendingPayment, statusCounts } from './support/fixtures.ts'
import { freeSlots, slotsAtTheEnd, slotsUpTo } from './support/slots.ts'
import { sweepTwoHoldsInTurn } from './support/sweeps.ts'

let db: TestDatabase
let worker: NestFastifyApplication
let sweeper: ExpirySweeper
let drops: DropsRepository

beforeAll(async () => {
  Logger.overrideLogger(false)
  db = await createTestDatabase()
  return () => db.drop()
})

beforeAll(async () => {
  worker = await startWorker(db)
  sweeper = worker.get(ExpirySweeper)
  drops = worker.get(DropsRepository)
  return () => worker.close()
})

async function aSellingDrop(stock: number, approach: Approach = 'update'): Promise<number> {
  const dropId = await drops.create(aDrop({ stock, approach }))
  await db.pool.query(`UPDATE drops SET status = 'selling' WHERE id = $1`, [dropId])
  return dropId
}

async function holdsIn(dropId: number, count: number, expiresInMs: number): Promise<string[]> {
  const holds: string[] = []
  for (const { accountId } of await insertBuyers(db.pool, count)) holds.push((await insertHold(db.pool, dropId, accountId, expiresInMs)).id)
  return holds
}

describe('the expiry sweeper', () => {
  it('expires every hold past its deadline in one sweep, batch after batch, and gives each unit back with it', async () => {
    const dropId = await aSellingDrop(1300)
    await holdsIn(dropId, 1200, -1000)
    await holdsIn(dropId, 3, 60_000)

    await sweeper.sweep()

    expect(await statusCounts(db.pool, dropId)).toEqual({ expired: 1200, held: 3 })
    expect(await availableIn(db.pool, dropId)).toBe(1297)
  })

  it('times every tick, idle ones too, and logs them a second at a time with what they released', async () => {
    const logged = vi.spyOn(Logger.prototype, 'log')
    onTestFinished(() => {
      logged.mockRestore()
    })
    const sweptLines = () => logged.mock.calls.map(([message]) => String(message)).filter((message) => message.startsWith('swept '))
    const sweepUntilLogged = async () => {
      const before = sweptLines().length
      while (sweptLines().length === before) {
        await sweeper.sweep()
        await sleep(50)
      }
      return sweptLines().slice(before)
    }
    await sweepUntilLogged()
    const dropId = await aSellingDrop(10)
    await holdsIn(dropId, 3, -1000)

    const [line, ...more] = await sweepUntilLogged()

    expect(more).toEqual([])
    expect(line).toMatch(/^swept 3 expired holds in \d+ ticks over 1\d{3} ms, busy \d+\.\d{2} ms: \d+\.\d{2}( \d+\.\d{2})+$/)
  })

  it('leaves an order alone once its hold time has passed, and expires and gives back only the holds that are due', async () => {
    const dropId = await drops.create(aDrop({ stock: 5 }))
    await insertOrderPastItsHold(db.pool, dropId)
    await insertHold(db.pool, dropId, (await aBuyer(db.pool)).accountId, -1000)

    expect(await worker.get(ReservationsRepository).expireDue(dropId, sweepBatch)).toEqual({ expired: 1, slots: [] })
    expect(await statusCounts(db.pool, dropId)).toEqual({ confirmed: 1, expired: 1 })
    expect(await availableIn(db.pool, dropId)).toBe(4)
  })

  it('gives the unit of an expired hold back once, and not again on the next sweep of its drop', async () => {
    const { dropId, stock, verdict } = await sweepTwoHoldsInTurn(db, drops, worker.get(ReservationsRepository))

    expect(await statusCounts(db.pool, dropId)).toEqual({ expired: 2 })
    expect(await availableIn(db.pool, dropId)).toBe(stock)
    expect(verdict.violations).toEqual([])
  })

  it('expires each hold once and gives its unit back once when two workers sweep at the same moment', async () => {
    const dropId = await aSellingDrop(600)
    const changeSlot = `sweep_${randomUUID().replaceAll('-', '')}`
    await createChangeSlot(db.url, changeSlot)
    onTestFinished(() => dropChangeSlot(db.url, changeSlot))
    await holdsIn(dropId, 600, -1000)

    await Promise.all([sweeper.sweep(), sweeper.sweep()])

    expect(await statusCounts(db.pool, dropId)).toEqual({ expired: 600 })
    expect(await availableIn(db.pool, dropId)).toBe(600)
    expect((await checkRun({ databaseUrl: db.url, changeSlot, dropId })).violations).toEqual([])
  })

  it('gives each slot of an expired redis hold back to Redis after the commit, with two workers sweeping at the same moment', async () => {
    const dropId = await aSellingDrop(600, 'redis')
    const changeSlot = `sweep_${randomUUID().replaceAll('-', '')}`
    await createChangeSlot(db.url, changeSlot)
    onTestFinished(() => dropChangeSlot(db.url, changeSlot))
    await holdsIn(dropId, 600, -1000)

    await Promise.all([sweeper.sweep(), sweeper.sweep()])

    const redis = worker.get(Redis)
    expect(await statusCounts(db.pool, dropId)).toEqual({ expired: 600 })
    expect(await freeSlots(redis, dropId)).toEqual(slotsUpTo(600))
    expect((await checkRun({ databaseUrl: db.url, changeSlot, dropId, redis: await slotsAtTheEnd(redis, dropId, null) })).violations).toEqual([])
  })

  it('sweeps the other drops when one of them fails, and reports the one that did', async () => {
    const failing = await aSellingDrop(2)
    const healthy = await aSellingDrop(2)
    await holdsIn(failing, 1, -1000)
    await holdsIn(healthy, 1, -1000)
    const reservations = worker.get(ReservationsRepository)
    const expireDue = reservations.expireDue.bind(reservations)
    const spy = vi
      .spyOn(reservations, 'expireDue')
      .mockImplementation((dropId, limit) => (dropId === failing ? Promise.reject(new Error('lock timeout')) : expireDue(dropId, limit)))
    onTestFinished(() => {
      spy.mockRestore()
    })

    await expect(sweeper.sweep()).rejects.toThrow(`could not sweep drop ${String(failing)} (lock timeout)`)
    expect(await statusCounts(db.pool, healthy)).toEqual({ expired: 1 })
  })

  it('announces the units a drop got back even when a later batch of its sweep fails', async () => {
    const dropId = await aSellingDrop(sweepBatch + 1)
    await holdsIn(dropId, sweepBatch + 1, -1000)
    const releases = worker.get(Releases)
    const expire = releases.expireDue.bind(releases)
    let batches = 0
    const failing = vi.spyOn(releases, 'expireDue').mockImplementation(async (id, limit) => {
      batches += id === dropId ? 1 : 0
      if (id === dropId && batches === 2) throw new Error('the second batch failed')
      return expire(id, limit)
    })
    const announced = vi.spyOn(worker.get(ReservationsRepository), 'announceUnitsBack')
    onTestFinished(() => {
      failing.mockRestore()
      announced.mockRestore()
    })

    await expect(sweeper.sweep()).rejects.toThrow(`drop ${String(dropId)} (the second batch failed)`)

    expect(await availableIn(db.pool, dropId)).toBe(sweepBatch)
    expect(announced).toHaveBeenCalledWith(dropId)
  })

  it('expires the due holds of a drop whatever status the drop job has given it so far', async () => {
    const dropId = await drops.create(aDrop({ stock: 5 }))
    await holdsIn(dropId, 2, -1000)

    await sweeper.sweep()

    expect(await statusCounts(db.pool, dropId)).toEqual({ expired: 2 })
  })

  it('fails a payment left pending for 30 s by a crash, also in a drop that has settled since, and leaves a younger one alone', async () => {
    const dropId = await aSellingDrop(5)
    const [stale, young] = await holdsIn(dropId, 2, 60_000)
    if (!stale || !young) throw new Error('the holds were not created')
    await insertPendingPayment(db.pool, stale, 31_000)
    await insertPendingPayment(db.pool, young, 1000)
    const settled = await drops.create(aDrop({ stock: 1 }))
    const [buyer] = await insertBuyers(db.pool, 1)
    if (!buyer) throw new Error('no buyer inserted')
    const leftOver = (await insertHold(db.pool, settled, buyer.accountId, 60_000)).id
    await insertPendingPayment(db.pool, leftOver, 31_000)
    await db.pool.query("UPDATE drops SET status = 'settled' WHERE id = $1", [settled])

    await sweeper.sweep()

    const { rows } = await db.pool.query<{ reservation_id: string; status: string }>(
      'SELECT reservation_id, status FROM payments WHERE reservation_id = ANY($1)',
      [[stale, young, leftOver]],
    )
    expect(Object.fromEntries(rows.map((row) => [row.reservation_id, row.status]))).toEqual({ [stale]: 'failed', [young]: 'pending', [leftOver]: 'failed' })
  })
})
