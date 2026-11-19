import pg from 'pg'
import { decodeTransactions, parseMicros } from './decoding.ts'
import { checkEndState, type FinalState, type Payment } from './end-state.ts'
import type { Approach, DropFacts, PaymentStatus, QueuedRequest, QueuedRequestStatus, Reservation, ReservationStatus, Violation } from './model.ts'
import { checkStreamAgainstEnd, replay } from './replay.ts'
import { visibleIn } from './snapshot.ts'
import { checkSlotReturns, type Recovery } from './slot-returns.ts'
import type { Outage, SlotSampling } from './slot-samples.ts'
import { checkTold, type Told } from './told.ts'

type Client = pg.Client

async function withClient<T>(url: string, work: (client: Client) => Promise<T>): Promise<T> {
  const client = new pg.Client(url)
  client.on('error', () => undefined)
  await client.connect()
  try {
    return await work(client)
  } finally {
    await client.end()
  }
}

export interface RunToCheck {
  databaseUrl: string
  changeSlot: string
  dropId: number
  told?: Told
  redis?: { freeSlots: readonly number[]; sampling: SlotSampling | null; faults: boolean; outages: readonly Outage[] }
}

export interface SettledDrop {
  databaseUrl: string
  dropId: number
  told?: Told
  freeSlots?: readonly number[]
  timeoutMs: number
}

export interface Verdict {
  violations: Violation[]
  maxOversell: number
  oversellAtEnd: number
  unsold: number
  stuck: number | null
  longestOverdueMs: number
  soldOutAt: Date | null
  unknownOutcomes: number | null
  longestSlotOutMs: number | null
  longestSlotSampleGapMs: number | null
  sparseSampling: string | null
  recoveries: Recovery[]
}

export async function createChangeSlot(databaseUrl: string, name: string): Promise<void> {
  await withClient(databaseUrl, (client) => client.query("SELECT pg_create_logical_replication_slot($1, 'test_decoding')", [name]))
}

export async function dropChangeSlot(databaseUrl: string, name: string): Promise<void> {
  await withClient(databaseUrl, (client) => client.query('SELECT pg_drop_replication_slot($1)', [name]))
}

async function beginFinalRead(client: Client): Promise<{ snapshot: string; readAt: Date }> {
  await client.query("SET TIME ZONE 'UTC'")
  await client.query("SET DateStyle = 'ISO, MDY'")
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
  const {
    rows: [current],
  } = await client.query<{ snapshot: string; read_at: Date }>('SELECT pg_current_snapshot()::text AS snapshot, clock_timestamp() AS read_at')
  if (!current) throw new Error('reading the snapshot returned no row')
  return { snapshot: current.snapshot, readAt: current.read_at }
}

export async function checkSettled(drop: SettledDrop): Promise<Violation[]> {
  const state = await withClient(drop.databaseUrl, async (client) => {
    await client.query("SELECT set_config('transaction_timeout', $1, false)", [String(drop.timeoutMs)])
    const { readAt } = await beginFinalRead(client)
    const state = await readFinalState(client, drop.dropId, readAt)
    await client.query('COMMIT')
    return state
  })
  const end = checkEndState({ ...state, ...(drop.freeSlots && { freeSlots: drop.freeSlots }) })
  return [...end.violations, ...(drop.told ? checkTold(drop.told, state.reservations).violations : [])]
}

export async function checkRun(run: RunToCheck): Promise<Verdict> {
  const { lines, state, snapshot } = await withClient(run.databaseUrl, async (client) => {
    const current = await beginFinalRead(client)
    const state = await readFinalState(client, run.dropId, current.readAt)
    const changes = await client.query<{ data: string }>(
      `SELECT data FROM pg_logical_slot_peek_changes($1, NULL, NULL, 'include-xids', '1', 'include-timestamp', '1', 'skip-empty-xacts', '1')
         WHERE data LIKE 'BEGIN %' OR data LIKE 'COMMIT %' OR data LIKE 'table public.reservations:%' OR data LIKE 'table public.drop_stock:%'
           OR data LIKE 'table %: TRUNCATE:%'`,
      [run.changeSlot],
    )
    await client.query('COMMIT')
    return { lines: changes.rows.map((row) => row.data), state, snapshot: current.snapshot }
  })
  const visible = visibleIn(snapshot)
  const replayed = replay(
    state.drop,
    decodeTransactions(lines).filter((transaction) => visible(transaction.xid)),
  )
  const end = checkEndState({ ...state, ...(run.redis && { freeSlots: run.redis.freeSlots }) })
  const told = run.told && checkTold(run.told, state.reservations)
  const slots = run.redis?.sampling && checkSlotReturns(state.drop.stock, run.redis.sampling, replayed.slotChanges, run.redis.faults, run.redis.outages)
  return {
    violations: [
      ...replayed.violations,
      ...checkStreamAgainstEnd(replayed, state),
      ...end.violations,
      ...(told?.violations ?? []),
      ...(slots?.violations ?? []),
    ],
    maxOversell: Math.max(0, replayed.maxTaken - state.drop.stock),
    oversellAtEnd: Math.max(0, end.taken - state.drop.stock),
    unsold: end.unsold,
    stuck: end.stuck,
    longestOverdueMs: Math.max(replayed.longestOverdueMs, end.longestOverdueMs),
    soldOutAt: replayed.soldOutAt,
    unknownOutcomes: told?.unknownOutcomes ?? null,
    longestSlotOutMs: slots?.longestOutMs ?? null,
    longestSlotSampleGapMs: slots?.longestGapMs ?? null,
    sparseSampling: slots?.sparse ?? null,
    recoveries: slots?.recoveries ?? [],
  }
}

async function readFinalState(client: Client, dropId: number, readAt: Date): Promise<FinalState> {
  const drops = await client.query<{ stock: number; approach: Approach; starts_at: Date; ends_at: Date; ended_at: Date | null }>(
    'SELECT stock, approach, starts_at, ends_at, ended_at FROM drops WHERE id = $1',
    [dropId],
  )
  const [row] = drops.rows
  if (!row) throw new Error(`drop ${String(dropId)} does not exist`)
  const drop: DropFacts = { id: dropId, stock: row.stock, approach: row.approach, startsAt: row.starts_at, endsAt: row.ends_at, endedAt: row.ended_at }
  const stock = await client.query<{ available: number }>('SELECT available FROM drop_stock WHERE drop_id = $1', [dropId])
  const reservations = await client.query<{
    id: string
    account_id: string
    idempotency_key: string
    status: ReservationStatus
    slot: number | null
    expires_at: Date
    confirmed_at: Date | null
    released_at: Date | null
  }>('SELECT id, account_id, idempotency_key, status, slot, expires_at, confirmed_at, released_at FROM reservations WHERE drop_id = $1', [dropId])
  const requests = await client.query<{
    id: string
    account_id: string
    status: QueuedRequestStatus
    reservation_id: string | null
    created_at: string
    decided_at: string | null
  }>('SELECT id, account_id, status, reservation_id, created_at::text, decided_at::text FROM purchase_requests WHERE drop_id = $1', [dropId])
  const payments = await client.query<{ reservation_id: string; status: PaymentStatus }>(
    'SELECT p.reservation_id, p.status FROM payments p JOIN reservations r ON r.id = p.reservation_id WHERE r.drop_id = $1',
    [dropId],
  )
  return {
    drop,
    readAt,
    available: stock.rows[0]?.available ?? null,
    reservations: reservations.rows.map((reservation): Reservation => ({
      id: reservation.id,
      accountId: reservation.account_id,
      idempotencyKey: reservation.idempotency_key,
      status: reservation.status,
      slot: reservation.slot,
      expiresAt: reservation.expires_at,
      confirmedAt: reservation.confirmed_at,
      releasedAt: reservation.released_at,
    })),
    payments: payments.rows.map((payment): Payment => ({ reservationId: payment.reservation_id, status: payment.status })),
    requests: requests.rows.map((request): QueuedRequest => ({
      id: Number(request.id),
      accountId: request.account_id,
      status: request.status,
      reservationId: request.reservation_id,
      createdAtMicros: parseMicros(request.created_at),
      decidedAtMicros: request.decided_at === null ? null : parseMicros(request.decided_at),
    })),
  }
}
