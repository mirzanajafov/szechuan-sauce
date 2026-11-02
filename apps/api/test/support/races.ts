import { setTimeout as delay } from 'node:timers/promises'
import type { Redis } from 'ioredis'
import type pg from 'pg'
import { sweepBatch } from '../../src/reservations/expiry-sweeper.ts'
import type { Releases } from '../../src/reservations/releases.ts'
import type { ReservationsRepository } from '../../src/reservations/reservations.repository.ts'
import { type Hold, insertBuyers, insertHold, insertPendingPayment } from './fixtures.ts'
import { freeSlots } from './slots.ts'

export interface Race {
  pool: pg.Pool
  reservations: ReservationsRepository
  releases: Releases
  lanes: readonly number[]
  rounds: number
}

interface Contest {
  lane: number
  dropId: number
  hold: Hold
  paymentId: string
  accountId: string
}

const expiresInMs = 50
const offsetMs = 2
const tripsBeforeConfirm = 2.5
const aimStepMs = 0.5
const cancelAfterMs = 20

async function roundTripMs(pool: pg.Pool): Promise<number> {
  const trips: number[] = []
  for (let trip = 0; trip < 21; trip += 1) {
    const sent = performance.now()
    await pool.query('SELECT 1')
    trips.push(performance.now() - sent)
  }
  return trips.sort((a, b) => a - b)[10] ?? 0
}

function untilNear(at: number): Promise<void> {
  return delay(Math.max(0, at + (Math.random() * 2 - 1) * offsetMs - Date.now()))
}

async function runLanes(race: Race, holdForMs: number, play: (contest: Contest) => Promise<unknown>): Promise<void> {
  const buyers = await insertBuyers(race.pool, race.lanes.length * race.rounds)
  await Promise.all(
    race.lanes.map(async (dropId, lane) => {
      for (const { accountId } of buyers.slice(lane * race.rounds, (lane + 1) * race.rounds)) {
        const hold = await insertHold(race.pool, dropId, accountId, holdForMs)
        await play({ lane, dropId, hold, paymentId: await insertPendingPayment(race.pool, hold.id), accountId })
      }
    }),
  )
}

async function raceAConfirm(race: Race, holdForMs: number, moment: (hold: Hold) => number, rival: (contest: Contest) => Promise<unknown>): Promise<void> {
  const firstLead = tripsBeforeConfirm * (await roundTripMs(race.pool))
  const leads = race.lanes.map(() => firstLead)
  await runLanes(race, holdForMs, async (contest) => {
    const at = moment(contest.hold)
    const lead = leads[contest.lane] ?? firstLead
    const [confirm] = await Promise.all([
      untilNear(at - lead).then(() => race.reservations.confirmPaid(contest.hold.id, contest.paymentId)),
      untilNear(at).then(() => rival(contest)),
    ])
    leads[contest.lane] = lead + (confirm === 'confirmed' ? -aimStepMs : aimStepMs)
  })
}

export async function raceConfirmAgainstExpiry(race: Race): Promise<void> {
  await raceAConfirm(
    race,
    expiresInMs,
    (hold) => hold.expiresAt.getTime(),
    ({ dropId }) => race.releases.expireDue(dropId, sweepBatch),
  )
  await delay(expiresInMs)
  await Promise.all(race.lanes.map((dropId) => race.releases.expireDue(dropId, sweepBatch)))
}

export function raceConfirmAgainstCancel(race: Race): Promise<void> {
  return raceAConfirm(
    race,
    60_000,
    () => Date.now() + cancelAfterMs,
    ({ hold, accountId }) => race.releases.cancel(hold.id, accountId),
  )
}

export async function outcomesOf(race: Race): Promise<Record<string, number>> {
  const { rows } = await race.pool.query<{ reservation: string; payment: string; count: number }>(
    `SELECT r.status AS reservation, p.status AS payment, count(*)::int AS count
     FROM reservations r JOIN payments p ON p.reservation_id = r.id
     WHERE r.drop_id = ANY($1) GROUP BY 1, 2`,
    [race.lanes],
  )
  return Object.fromEntries(rows.map((row) => [`${row.reservation} ${row.payment}`, row.count]))
}

export async function lanesOutOfStep(race: Race): Promise<number[]> {
  const { rows } = await race.pool.query<{ id: string }>(
    `SELECT d.id FROM drops d JOIN drop_stock s ON s.drop_id = d.id
     WHERE d.id = ANY($1)
       AND s.available <> d.stock - (SELECT count(*) FROM reservations r WHERE r.drop_id = d.id AND r.status IN ('held', 'confirmed'))`,
    [race.lanes],
  )
  return rows.map((row) => Number(row.id))
}

export async function slotsOutOfStep(race: Race, redis: Redis): Promise<number[]> {
  const { rows } = await race.pool.query<{ drop_id: string; slots: number[] }>(
    `SELECT drop_id, array_agg(slot ORDER BY slot) AS slots FROM reservations
     WHERE drop_id = ANY($1) AND status IN ('expired', 'cancelled') GROUP BY drop_id`,
    [race.lanes],
  )
  const released = new Map(rows.map((row) => [Number(row.drop_id), row.slots.join()]))
  const lanes = await Promise.all(race.lanes.map(async (lane) => ({ lane, free: (await freeSlots(redis, lane)).join() })))
  return lanes.filter(({ lane, free }) => free !== (released.get(lane) ?? '')).map(({ lane }) => lane)
}
