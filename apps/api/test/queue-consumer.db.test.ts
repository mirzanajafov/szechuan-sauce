import { randomUUID } from 'node:crypto'
import { Logger } from '@nestjs/common'
import { checkRun, createChangeSlot, dropChangeSlot } from '@szechuan/invariants'
import pg from 'pg'
import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { WorkerConfig } from '../src/config.ts'
import { keeperName } from '../src/drops/drop-keepers.ts'
import { DropsRepository } from '../src/drops/drops.repository.ts'
import { QueueConsumer } from '../src/queue/queue-consumer.ts'
import { type Batch, QueueRepository, requestsDecided } from '../src/queue/queue.repository.ts'
import { ExpirySweeper } from '../src/reservations/expiry-sweeper.ts'
import { Releases } from '../src/reservations/releases.ts'
import { ReservationsRepository } from '../src/reservations/reservations.repository.ts'
import { startWorker } from './support/apps.ts'
import { aDrop, never } from './support/builders.ts'
import { aClient, createTestDatabase, type TestDatabase } from './support/database.ts'
import { aBuyer, availableIn, deadlinesAround, expireHolds, insertHold, insertPendingPayment, insertRequests, requestStatuses } from './support/fixtures.ts'
import { until } from './support/until.ts'

let db: TestDatabase

beforeAll(async () => {
  Logger.overrideLogger(false)
  db = await createTestDatabase()
  return () => db.drop()
})

async function aWorker(settings: Partial<WorkerConfig> = {}) {
  const worker = await startWorker(db, settings)
  onTestFinished(() => worker.close())
  return { consumer: worker.get(QueueConsumer), queue: worker.get(QueueRepository), drops: worker.get(DropsRepository), worker }
}

async function aQueueDrop(drops: DropsRepository, stock: number): Promise<number> {
  return drops.create(aDrop({ approach: 'queue', stock }))
}

const times = (count: number, status: string) => Array.from({ length: count }, () => status)

async function aBatchWaitingOnALock(queue: QueueRepository, dropId: number): Promise<{ deciding: Promise<Batch> }> {
  const batch = await aClient(db)
  const {
    rows: [backend],
  } = await batch.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
  if (!backend) throw new Error('reading the batch connection backend pid returned no row')
  let settled = false
  const deciding = queue.decideBatch(batch, dropId)
  const settle = () => {
    settled = true
  }
  deciding.then(settle, settle)
  await until('the batch to wait on a lock', async () => {
    if (settled) {
      await deciding
      throw new Error('the batch finished without waiting on a lock')
    }
    const { rows } = await db.pool.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'", [backend.pid])
    return rows.length > 0
  })
  return { deciding }
}

async function liveHold(dropId: number, expiresInMs = 60_000) {
  return insertHold(db.pool, dropId, (await aBuyer(db.pool)).accountId, expiresInMs)
}

async function keeperConnections(dropId: number): Promise<number | null> {
  const { rowCount } = await db.pool.query('SELECT 1 FROM pg_stat_activity WHERE application_name = $1', [keeperName('queue', dropId)])
  return rowCount
}

describe('the queue consumer', () => {
  it("announces a batch that decided something with its drop's id, and stays quiet after one that decided nothing", async () => {
    const { queue, drops } = await aWorker()
    const dropId = await aQueueDrop(drops, 1)
    const listener = await aClient(db)
    const heard: string[] = []
    listener.on('notification', (message) => {
      if (message.payload !== undefined) heard.push(message.payload)
    })
    await listener.query(`LISTEN ${requestsDecided}`)
    const client = await aClient(db)
    await insertRequests(db.pool, dropId, 2)

    await queue.decideBatch(client, dropId)
    await until('the batch to be announced', () => heard.length === 1)
    await queue.decideBatch(client, dropId)
    await listener.query('SELECT 1')

    expect(await requestStatuses(db.pool, dropId)).toEqual(['reserved', 'pending'])
    expect(heard).toEqual([String(dropId)])
  })

  it('reserves the first requests up to what is available, keeps waiting as many as there are holds that could come back, its own new ones too, and tells the rest sold out', async () => {
    const { consumer, drops } = await aWorker()
    const dropId = await aQueueDrop(drops, 5)
    await liveHold(dropId)
    await liveHold(dropId)
    await insertRequests(db.pool, dropId, 10)

    await consumer.tick()

    expect(await requestStatuses(db.pool, dropId)).toEqual([...times(3, 'reserved'), ...times(5, 'pending'), ...times(2, 'sold_out')])
    const reserved = await db.pool.query(
      `SELECT 1 FROM purchase_requests p JOIN reservations r ON r.id = p.reservation_id AND r.account_id = p.account_id AND r.status = 'held'
       WHERE p.drop_id = $1 AND p.status = 'reserved'`,
      [dropId],
    )
    expect(reserved.rowCount).toBe(3)
    expect(await availableIn(db.pool, dropId)).toBe(0)
  })

  it("holds a reserved request's unit for the drop's hold time, counted from the batch that reserved it", async () => {
    const { queue, drops } = await aWorker()
    const holdSeconds = 20
    const dropId = await drops.create(aDrop({ approach: 'queue', stock: 5, holdSeconds }))
    await insertRequests(db.pool, dropId, 1)
    await db.pool.query("UPDATE purchase_requests SET created_at = created_at - interval '1 minute' WHERE drop_id = $1", [dropId])
    const client = await aClient(db)

    const [, deadlines] = await deadlinesAround(db.pool, holdSeconds, () => queue.decideBatch(client, dropId))

    const holds = await db.pool.query<{ expires_at: Date }>(
      'SELECT r.expires_at FROM purchase_requests p JOIN reservations r ON r.id = p.reservation_id WHERE p.drop_id = $1',
      [dropId],
    )
    expect(holds.rows).toHaveLength(1)
    expect(holds.rows[0]?.expires_at.getTime()).toBeGreaterThanOrEqual(deadlines.earliest)
    expect(holds.rows[0]?.expires_at.getTime()).toBeLessThanOrEqual(deadlines.latest)
  })

  it('reads on past a first read the waiting window fills, so the requests behind the window are told sold out', async () => {
    const { consumer, drops } = await aWorker()
    const dropId = await aQueueDrop(drops, 1000)
    await db.pool.query(
      `WITH holders AS (INSERT INTO accounts (id) SELECT gen_random_uuid() FROM generate_series(1, 1000) RETURNING id),
         held AS (
           INSERT INTO reservations (id, drop_id, account_id, idempotency_key, status, expires_at)
           SELECT gen_random_uuid(), $1, id, 'key-0001', 'held', clock_timestamp() + interval '1 minute' FROM holders
         )
       UPDATE drop_stock SET available = 0 WHERE drop_id = $1`,
      [dropId],
    )
    await insertRequests(db.pool, dropId, 2001)

    await consumer.tick()

    expect(await requestStatuses(db.pool, dropId)).toEqual([...times(1000, 'pending'), ...times(1001, 'sold_out')])
  })

  it('keeps deciding the drops it holds when listing the drops fails', async () => {
    const { consumer, drops } = await aWorker()
    const dropId = await aQueueDrop(drops, 5)
    await consumer.tick()
    await insertRequests(db.pool, dropId, 2)
    await new Promise((resolve) => setTimeout(resolve, 250))
    vi.spyOn(drops, 'queueDropsToDecide').mockRejectedValueOnce(new Error('the pool is gone'))

    await expect(consumer.tick()).rejects.toThrow('could not decide queued purchases: the listing (the pool is gone)')

    expect(await requestStatuses(db.pool, dropId)).toEqual(['reserved', 'reserved'])
  })

  it('counts the holds a batch it waited on committed in its window, so a request their units could still reach is not told sold out', async () => {
    const { queue, drops } = await aWorker()
    const dropId = await aQueueDrop(drops, 5)
    await insertRequests(db.pool, dropId, 7)
    const other = await aClient(db)
    await other.query('BEGIN')
    await other.query('SELECT available FROM drop_stock WHERE drop_id = $1 FOR UPDATE', [dropId])
    await other.query(
      `WITH holders AS (INSERT INTO accounts (id) SELECT gen_random_uuid() FROM generate_series(1, 5) RETURNING id)
       INSERT INTO reservations (id, drop_id, account_id, idempotency_key, status, expires_at)
       SELECT gen_random_uuid(), $1, id, 'key-0001', 'held', clock_timestamp() + interval '1 minute' FROM holders`,
      [dropId],
    )
    await other.query('UPDATE drop_stock SET available = 0 WHERE drop_id = $1', [dropId])
    const { deciding } = await aBatchWaitingOnALock(queue, dropId)

    await other.query('COMMIT')
    await deciding

    expect(await requestStatuses(db.pool, dropId)).toEqual([...times(5, 'pending'), ...times(2, 'sold_out')])
  })

  it.each([
    ['a batch that changed it', 'UPDATE drop_stock SET version = version + 1 WHERE drop_id = $1'],
    ['a lock that left it as it was', undefined],
  ])("sells out a batch that waited on the counter row past the drop's end, behind %s", async (_, change) => {
    const { queue, drops } = await aWorker()
    const dropId = await aQueueDrop(drops, 5)
    await insertRequests(db.pool, dropId, 2)
    const other = await aClient(db)
    await other.query('BEGIN')
    await other.query('SELECT available FROM drop_stock WHERE drop_id = $1 FOR UPDATE', [dropId])
    const { deciding } = await aBatchWaitingOnALock(queue, dropId)
    await db.pool.query('UPDATE drops SET ends_at = clock_timestamp() WHERE id = $1', [dropId])

    if (change) await other.query(change, [dropId])
    await other.query('COMMIT')
    await deciding

    expect(await requestStatuses(db.pool, dropId)).toEqual(['sold_out', 'sold_out'])
    const { rows } = await db.pool.query<{ after_the_end: boolean }>(
      'SELECT bool_and(p.decided_at >= d.ends_at) AS after_the_end FROM purchase_requests p JOIN drops d ON d.id = p.drop_id WHERE p.drop_id = $1',
      [dropId],
    )
    expect(rows[0]?.after_the_end).toBe(true)
  })

  it('stamps a request that committed while the batch waited to read the pending ones no earlier than it was created', async () => {
    const { queue, drops } = await aWorker()
    const dropId = await aQueueDrop(drops, 1)
    const { accountId } = await aBuyer(db.pool)
    const other = await aClient(db)
    await other.query('BEGIN')
    await other.query('LOCK TABLE purchase_requests IN ACCESS EXCLUSIVE MODE')
    const { deciding } = await aBatchWaitingOnALock(queue, dropId)
    await other.query(
      `INSERT INTO purchase_requests (drop_id, account_id, idempotency_key, status, created_at) VALUES ($1, $2, 'key-0001', 'pending', clock_timestamp())`,
      [dropId, accountId],
    )

    await other.query('COMMIT')
    await deciding

    const { rows } = await db.pool.query<{ status: string; in_order: boolean }>(
      'SELECT status, decided_at >= created_at AS in_order FROM purchase_requests WHERE drop_id = $1',
      [dropId],
    )
    expect(rows).toEqual([{ status: 'reserved', in_order: true }])
  })

  it('stamps every request a batch decides with one reading', async () => {
    const { queue, drops } = await aWorker()
    const dropId = await aQueueDrop(drops, 1)
    await insertRequests(db.pool, dropId, 3)

    await queue.decideBatch(await aClient(db), dropId)

    expect(await requestStatuses(db.pool, dropId)).toEqual(['reserved', 'pending', 'sold_out'])
    const { rows } = await db.pool.query<{ stamps: number }>('SELECT count(DISTINCT decided_at)::int AS stamps FROM purchase_requests WHERE drop_id = $1', [
      dropId,
    ])
    expect(rows[0]?.stamps).toBe(1)
  })

  it('decides every request exactly once, and the checker finds nothing, with two consumers deciding one drop at once and no lock between them', async () => {
    const { queue, drops } = await aWorker()
    const dropId = await aQueueDrop(drops, 50)
    const changeSlot = `queue_${randomUUID().replaceAll('-', '')}`
    await createChangeSlot(db.url, changeSlot)
    onTestFinished(() => dropChangeSlot(db.url, changeSlot))
    let arriving = true
    const decideUntilEmpty = async (client: pg.Client) => {
      let decided = 0
      for (;;) {
        const batch = await queue.decideBatch(client, dropId)
        decided += batch.decided.length
        if (!arriving && batch.decided.length === 0 && (await queue.highestPending(client, dropId)) === undefined) return decided
      }
    }
    const deciding = Promise.all([decideUntilEmpty(await aClient(db)), decideUntilEmpty(await aClient(db))])

    for (let wave = 0; wave < 20; wave += 1) await insertRequests(db.pool, dropId, 20)
    await until('the consumers to reserve every unit', async () => (await availableIn(db.pool, dropId)) === 0)
    await db.pool.query('UPDATE drops SET ends_at = clock_timestamp() WHERE id = $1', [dropId])
    arriving = false
    const [first, second] = await deciding

    expect(first + second).toBe(400)
    const statuses = await requestStatuses(db.pool, dropId)
    expect({ reserved: statuses.filter((status) => status === 'reserved').length, soldOut: statuses.filter((status) => status === 'sold_out').length }).toEqual(
      {
        reserved: 50,
        soldOut: 350,
      },
    )
    expect((await checkRun({ databaseUrl: db.url, changeSlot, dropId })).violations).toEqual([])
  })

  it('hands the drop over when its holder dies in the middle of a batch: the standby decides it, and the old consumer does nothing after', async () => {
    const holder = await aWorker()
    const standby = await aWorker()
    const dropId = await aQueueDrop(holder.drops, 5)
    await insertRequests(db.pool, dropId, 3)
    const blocker = await aClient(db)
    await blocker.query('BEGIN')
    await blocker.query('SELECT available FROM drop_stock WHERE drop_id = $1 FOR UPDATE', [dropId])

    const interrupted = expect(holder.consumer.tick()).rejects.toThrow(`could not decide queued purchases: drop ${String(dropId)}`)
    await until('the holder to wait on the counter row in its batch', async () => {
      const { rows } = await db.pool.query<{ waiting: boolean }>(
        "SELECT wait_event_type = 'Lock' AS waiting FROM pg_stat_activity WHERE application_name = $1",
        [keeperName('queue', dropId)],
      )
      return rows[0]?.waiting === true
    })
    await db.pool.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1', [keeperName('queue', dropId)])
    await interrupted
    await blocker.query('ROLLBACK')
    expect(await requestStatuses(db.pool, dropId)).toEqual(['pending', 'pending', 'pending'])

    await standby.consumer.tick()
    expect(await requestStatuses(db.pool, dropId)).toEqual(['reserved', 'reserved', 'reserved'])
    await insertRequests(db.pool, dropId, 1)
    await holder.consumer.tick()

    expect(await requestStatuses(db.pool, dropId)).toEqual(['reserved', 'reserved', 'reserved', 'pending'])
    expect(await availableIn(db.pool, dropId)).toBe(2)
  })

  it('leaves a batch that decided nothing alone, without reading the same rows again, while nothing that could change it happens', async () => {
    const { consumer, queue, drops } = await aWorker({ queueIdleMs: never })
    const dropId = await aQueueDrop(drops, 1)
    await liveHold(dropId)
    await insertRequests(db.pool, dropId, 2)
    await consumer.tick()
    expect(await requestStatuses(db.pool, dropId)).toEqual(['pending', 'sold_out'])

    const batches = vi.spyOn(queue, 'decideBatch')
    await consumer.tick()
    await consumer.tick()

    expect(batches.mock.calls.filter(([, id]) => id === dropId)).toEqual([])
  })

  it('tells a request that arrives after an earlier one was told sold out that it is sold out too, though a unit comes back to the waiting request and then again', async () => {
    const { queue, drops, worker } = await aWorker()
    const dropId = await aQueueDrop(drops, 1)
    await insertRequests(db.pool, dropId, 3)
    const client = await aClient(db)
    await queue.decideBatch(client, dropId)
    expect(await requestStatuses(db.pool, dropId)).toEqual(['reserved', 'pending', 'sold_out'])
    await expireHolds(db.pool, worker.get(Releases), dropId)
    await queue.decideBatch(client, dropId)
    expect(await requestStatuses(db.pool, dropId)).toEqual(['reserved', 'reserved', 'sold_out'])
    await expireHolds(db.pool, worker.get(Releases), dropId)

    await insertRequests(db.pool, dropId, 1)
    await queue.decideBatch(client, dropId)

    expect(await requestStatuses(db.pool, dropId)).toEqual(['reserved', 'reserved', 'sold_out', 'sold_out'])
    expect(await availableIn(db.pool, dropId)).toBe(1)
  })

  it('still reserves a request below the first one told sold out that committed after it, when a unit comes back', async () => {
    const { queue, drops, worker } = await aWorker()
    const dropId = await aQueueDrop(drops, 1)
    const late = await aClient(db)
    await late.query('BEGIN')
    await insertRequests(late, dropId, 1)
    await insertRequests(db.pool, dropId, 3)
    const client = await aClient(db)
    await queue.decideBatch(client, dropId)
    await late.query('COMMIT')
    expect(await requestStatuses(db.pool, dropId)).toEqual(['pending', 'reserved', 'pending', 'sold_out'])
    await expireHolds(db.pool, worker.get(Releases), dropId)

    await queue.decideBatch(client, dropId)

    expect(await requestStatuses(db.pool, dropId)).toEqual(['reserved', 'reserved', 'pending', 'sold_out'])
  })

  it('decides a request with a lower id that committed after a higher one through its timer, with nothing arriving after it', async () => {
    const { consumer, drops } = await aWorker()
    const dropId = await aQueueDrop(drops, 5)
    const late = await aClient(db)
    await late.query('BEGIN')
    const [lower] = await insertRequests(late, dropId, 1)
    const [higher] = await insertRequests(db.pool, dropId, 1)
    if (!lower || !higher) throw new Error('inserting the requests returned none')
    expect(lower.id).toBeLessThan(higher.id)
    await consumer.tick()
    expect(await requestStatuses(db.pool, dropId)).toEqual(['reserved'])

    await late.query('COMMIT')

    await until('the timer to decide the late request', async () => {
      await consumer.tick()
      return (await requestStatuses(db.pool, dropId)).every((status) => status === 'reserved')
    })
    expect(await requestStatuses(db.pool, dropId)).toEqual(['reserved', 'reserved'])
  })

  it('tells a request waiting on a live hold sold out through its timer once that hold is confirmed', async () => {
    const { consumer, drops, worker } = await aWorker()
    const dropId = await aQueueDrop(drops, 1)
    const hold = await liveHold(dropId)
    await insertRequests(db.pool, dropId, 2)
    await consumer.tick()
    expect(await requestStatuses(db.pool, dropId)).toEqual(['pending', 'sold_out'])

    expect(await worker.get(ReservationsRepository).confirmPaid(hold.id, await insertPendingPayment(db.pool, hold.id))).toBe('confirmed')

    await until('the timer to tell the waiting request', async () => {
      await consumer.tick()
      return (await requestStatuses(db.pool, dropId))[0] === 'sold_out'
    })
  })

  it('wakes when the sweeper gives a unit back, without waiting for a timer', async () => {
    const { consumer, drops, worker } = await aWorker({ queueIdleMs: never })
    const dropId = await aQueueDrop(drops, 1)
    await liveHold(dropId, -1000)
    await insertRequests(db.pool, dropId, 2)
    await consumer.tick()
    expect(await requestStatuses(db.pool, dropId)).toEqual(['pending', 'sold_out'])

    await worker.get(ExpirySweeper).sweep()

    await until('the unit given back to reach the waiting request', async () => {
      await consumer.tick()
      return (await requestStatuses(db.pool, dropId))[0] === 'reserved'
    })
    expect(await availableIn(db.pool, dropId)).toBe(0)
  })

  it('leaves a drop before its start alone, with no connection of its own and no probe', async () => {
    const { consumer, drops } = await aWorker()
    const dropId = await drops.create(aDrop({ approach: 'queue', stock: 5, startsAt: new Date(Date.now() + 60_000) }))
    await insertRequests(db.pool, dropId, 1)

    await consumer.tick()

    expect(await requestStatuses(db.pool, dropId)).toEqual(['pending'])
    expect(await keeperConnections(dropId)).toBe(0)
  })

  it('holds a drop from a second before its start, so its first requests find a connection ready, and decides nothing before the start', async () => {
    const { consumer, queue, drops } = await aWorker()
    const startsAt = new Date(Date.now() + 60_000)
    const dropId = await drops.create(aDrop({ approach: 'queue', stock: 5, startsAt, opensAt: new Date(startsAt.getTime() - 60_000) }))
    const laterId = await drops.create(
      aDrop({ approach: 'queue', stock: 5, startsAt: new Date(startsAt.getTime() + 1000), opensAt: new Date(startsAt.getTime() - 60_000) }),
    )
    await insertRequests(db.pool, dropId, 1)
    vi.useFakeTimers({ toFake: ['Date'] })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    vi.setSystemTime(startsAt.getTime() - 500)

    await consumer.tick()

    expect(await keeperConnections(dropId)).toBe(1)
    expect(await keeperConnections(laterId)).toBe(0)
    expect(await queue.decideBatch(await aClient(db), dropId)).toMatchObject({ decided: [] })
    expect(await requestStatuses(db.pool, dropId)).toEqual(['pending'])
  })

  it("never stamps a request's decision before the drop's start", async () => {
    const { consumer, drops } = await aWorker()
    const startsAt = new Date(Date.now() + 300)
    const dropId = await drops.create(aDrop({ approach: 'queue', stock: 5, startsAt, opensAt: new Date(startsAt.getTime() - 60_000) }))
    await insertRequests(db.pool, dropId, 1)

    await until('the start to pass and the request to be decided', async () => {
      await consumer.tick()
      return (await requestStatuses(db.pool, dropId))[0] === 'reserved'
    })

    const {
      rows: [request],
    } = await db.pool.query<{ before_start: boolean }>(
      'SELECT p.decided_at < d.starts_at AS before_start FROM purchase_requests p JOIN drops d ON d.id = p.drop_id WHERE p.drop_id = $1',
      [dropId],
    )
    expect(request?.before_start).toBe(false)
  })

  it('tells every request still pending sold out once the drop has ended early, though units are left', async () => {
    const { consumer, drops } = await aWorker()
    const dropId = await aQueueDrop(drops, 5)
    await insertRequests(db.pool, dropId, 2)
    await db.pool.query(`UPDATE drops SET status = 'ended', ended_at = now() WHERE id = $1`, [dropId])

    await consumer.tick()

    expect(await requestStatuses(db.pool, dropId)).toEqual(['sold_out', 'sold_out'])
    expect(await availableIn(db.pool, dropId)).toBe(5)
  })

  it('tells every request still pending sold out once the drop has ended, though units are left', async () => {
    const { consumer, drops } = await aWorker()
    const dropId = await aQueueDrop(drops, 5)
    await insertRequests(db.pool, dropId, 3)
    await db.pool.query('UPDATE drops SET ends_at = clock_timestamp() WHERE id = $1', [dropId])

    await consumer.tick()

    expect(await requestStatuses(db.pool, dropId)).toEqual(['sold_out', 'sold_out', 'sold_out'])
    expect(await availableIn(db.pool, dropId)).toBe(5)
  })
})
