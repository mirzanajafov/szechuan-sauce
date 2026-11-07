import { ConsoleLogger, Logger } from '@nestjs/common'
import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { breaksAConstraint, tickFailures } from '../../../tools/lab/src/worker-log.ts'
import { DropsRepository } from '../src/drops/drops.repository.ts'
import { ReservationsRepository } from '../src/reservations/reservations.repository.ts'
import { SweepsByDeadlineAlone } from './mutants/reservations.ts'
import { startWorker } from './support/apps.ts'
import { aDrop } from './support/builders.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'
import { aBuyer, insertHold, insertOrderPastItsHold } from './support/fixtures.ts'

let db: TestDatabase

beforeAll(async () => {
  db = await createTestDatabase()
  return () => db.drop()
})

describe("a worker's failed tick, as the lab reads it from the worker's log", () => {
  it('M2: a sweeper that reaches for an order once its hold time has passed is refused by a CHECK, and its logged failure reads as a refused write', async () => {
    const worker = await startWorker(db, { swap: [ReservationsRepository, SweepsByDeadlineAlone], sweepTickMs: 20 })
    onTestFinished(() => worker.close())
    vi.stubEnv('NO_COLOR', '1')
    const printed: string[] = []
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      printed.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString())
      return true
    })
    onTestFinished(() => {
      vi.restoreAllMocks()
      vi.unstubAllEnvs()
      Logger.overrideLogger(false)
    })
    Logger.overrideLogger(new ConsoleLogger())

    const dropId = await worker.get(DropsRepository).create(aDrop({ stock: 5 }))
    await insertOrderPastItsHold(db.pool, dropId)
    await insertHold(db.pool, dropId, (await aBuyer(db.pool)).accountId, -1000)
    await vi.waitFor(() => {
      expect(printed.join('')).toContain('sweeping expired holds failed')
    })

    const log = printed
      .join('')
      .split('\n')
      .filter(Boolean)
      .map((line) => `2026-11-07T19:21:03.000000001Z ${line}`)
      .join('\n')
    const failures = tickFailures('szechuan-lab-worker-1', log)
    expect(failures.map((failure) => [failure.task, breaksAConstraint(failure)])).toEqual([['sweeping expired holds', true]])
    expect(failures[0]?.failure).toContain('reservations_confirmed_before_expiry')
  })
})
