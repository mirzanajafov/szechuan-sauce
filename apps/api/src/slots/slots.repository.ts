import type pg from 'pg'

export const slotConflicts = 'slot_conflicts'

export const slotChunk = 5000

export async function notifyConflict(connection: pg.Pool | pg.ClientBase, dropId: number): Promise<void> {
  await connection.query('SELECT pg_notify($1, $2)', [slotConflicts, String(dropId)])
}

export async function lockDrop(client: pg.ClientBase, dropId: number): Promise<boolean> {
  const { rows } = await client.query<{ locked: boolean }>("SELECT pg_try_advisory_lock(hashtextextended('slots ' || $1::bigint, 0)) AS locked", [dropId])
  return rows[0]?.locked === true
}

export async function databaseNow(client: pg.ClientBase): Promise<Date> {
  const { rows } = await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')
  const [row] = rows
  if (!row) throw new Error('reading the database clock returned no row')
  return row.now
}

export async function heldAmong(client: pg.ClientBase, dropId: number, slots: readonly number[]): Promise<Set<number>> {
  const { rows } = await client.query<{ slot: number }>(
    "SELECT slot FROM reservations WHERE drop_id = $1 AND slot = ANY($2::int[]) AND status IN ('held', 'confirmed')",
    [dropId, slots],
  )
  return new Set(rows.map((row) => row.slot))
}

export async function heldBetween(client: pg.ClientBase, dropId: number, first: number, last: number): Promise<number[]> {
  const { rows } = await client.query<{ slot: number }>(
    "SELECT slot FROM reservations WHERE drop_id = $1 AND slot BETWEEN $2 AND $3 AND status IN ('held', 'confirmed')",
    [dropId, first, last],
  )
  return rows.map((row) => row.slot)
}

export async function releasedBetween(client: pg.ClientBase, dropId: number, since: Date, until: Date): Promise<number[]> {
  const { rows } = await client.query<{ slot: number }>(
    `SELECT DISTINCT r.slot FROM reservations r
     WHERE r.drop_id = $1 AND r.status IN ('expired', 'cancelled') AND r.released_at >= $2 AND r.released_at < $3
       AND NOT EXISTS (
         SELECT 1 FROM reservations h WHERE h.drop_id = r.drop_id AND h.slot = r.slot AND h.status IN ('held', 'confirmed'))`,
    [dropId, since, until],
  )
  return rows.map((row) => row.slot)
}

export async function readForLoading(
  client: pg.ClientBase,
  dropId: number,
  write: (free: number[], claims: Map<string, number>) => Promise<void>,
): Promise<{ ended: boolean }> {
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
  try {
    const { rows } = await client.query<{ ended: boolean }>("SELECT status IN ('ended', 'settled') AS ended FROM drops WHERE id = $1", [dropId])
    const [drop] = rows
    if (!drop) throw new Error(`drop ${String(dropId)} disappeared while it was loaded`)
    await client.query(
      `DECLARE slot_load NO SCROLL CURSOR FOR
       SELECT s.slot, NULL::uuid AS account_id FROM drop_slots s
       WHERE s.drop_id = $1 AND NOT EXISTS (
         SELECT 1 FROM reservations r WHERE r.drop_id = s.drop_id AND r.slot = s.slot AND r.status IN ('held', 'confirmed'))
       UNION ALL
       SELECT slot, account_id FROM reservations WHERE drop_id = $1`,
      [dropId],
    )
    for (;;) {
      const batch = await client.query<{ slot: number; account_id: string | null }>(`FETCH ${String(slotChunk)} FROM slot_load`)
      if (batch.rows.length === 0) break
      const free: number[] = []
      const claims = new Map<string, number>()
      for (const row of batch.rows) {
        if (row.account_id === null) free.push(row.slot)
        else claims.set(row.account_id, row.slot)
      }
      await write(free, claims)
    }
    await client.query('COMMIT')
    return drop
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  }
}
