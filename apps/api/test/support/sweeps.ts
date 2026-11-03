import { randomUUID } from 'node:crypto'
import { checkRun, createChangeSlot, dropChangeSlot, type Verdict } from '@szechuan/invariants'
import { onTestFinished } from 'vitest'
import type { DropsRepository } from '../../src/drops/drops.repository.ts'
import { sweepBatch } from '../../src/reservations/expiry-sweeper.ts'
import type { ReservationsRepository } from '../../src/reservations/reservations.repository.ts'
import { aDrop } from './builders.ts'
import type { TestDatabase } from './database.ts'
import { aBuyer, insertHold } from './fixtures.ts'

export async function sweepTwoHoldsInTurn(
  db: TestDatabase,
  drops: DropsRepository,
  reservations: ReservationsRepository,
): Promise<{ dropId: number; stock: number; firstHold: string; verdict: Verdict }> {
  const stock = 5
  const dropId = await drops.create(aDrop({ stock }))
  const changeSlot = `sweeps_${randomUUID().replaceAll('-', '')}`
  await createChangeSlot(db.url, changeSlot)
  onTestFinished(() => dropChangeSlot(db.url, changeSlot))
  const first = await insertHold(db.pool, dropId, (await aBuyer(db.pool)).accountId, -1000)
  await reservations.expireDue(dropId, sweepBatch)
  await insertHold(db.pool, dropId, (await aBuyer(db.pool)).accountId, -1000)
  await reservations.expireDue(dropId, sweepBatch)
  return { dropId, stock, firstHold: first.id, verdict: await checkRun({ databaseUrl: db.url, changeSlot, dropId }) }
}
