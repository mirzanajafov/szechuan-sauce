import { Injectable } from '@nestjs/common'
import type pg from 'pg'
import { QueueRepository } from '../../src/queue/queue.repository.ts'

export const diedBetween = 'the consumer died after marking its requests reserved and before writing their reservations'

@Injectable()
export class MarksBeforeItReserves extends QueueRepository {
  protected override async reserve(
    client: pg.ClientBase,
    dropId: number,
    requests: readonly number[],
    _holdSeconds: number,
    decidedAt: string,
  ): Promise<number> {
    if (requests.length === 0) return 0
    const { rowCount } = await client.query(
      `UPDATE purchase_requests SET status = 'reserved', reservation_id = gen_random_uuid(), decided_at = $3::timestamptz
       WHERE drop_id = $1 AND id = ANY($2::bigint[]) AND status = 'pending'`,
      [dropId, requests, decidedAt],
    )
    await client.query('UPDATE drop_stock SET available = available - $2, version = version + 1 WHERE drop_id = $1', [dropId, rowCount ?? 0])
    await client.query('COMMIT')
    throw new Error(diedBetween)
  }
}

@Injectable()
export class IgnoresTheLine extends QueueRepository {
  protected override line(): number {
    return Infinity
  }
}
