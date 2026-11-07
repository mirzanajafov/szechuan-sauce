import { describe, expect, it } from 'vitest'
import { decodeTransactions, parseMicros } from '../src/decoding.ts'

const stream = [
  'BEGIN 901',
  "table public.reservations: INSERT: id[uuid]:'6f1c' drop_id[bigint]:7 idempotency_key[text]:'it''s a key' slot[integer]:null expires_at[timestamp with time zone]:'2026-10-28 12:00:10.123456+00'",
  'table public.drop_stock: UPDATE: drop_id[bigint]:7 available[integer]:999 version[bigint]:0',
  'COMMIT 901 (at 2026-10-28 12:00:00.500123+00)',
  'BEGIN 902',
  "table public.reservations: UPDATE: old-key: id[uuid]:'6f1c' new-tuple: id[uuid]:'6f1d' status[reservation_status]:'expired'",
  "table public.payments: DELETE: id[uuid]:'aa'",
  'COMMIT 902 (at 2026-10-28 12:00:01+00)',
]

describe('decoding the change stream', () => {
  it('reads transactions in commit order with their commit times to the microsecond and every column', () => {
    const [first, second] = decodeTransactions(stream)

    expect(first?.xid).toBe('901')
    expect(first?.committedAtMicros).toBe(Date.parse('2026-10-28T12:00:00.500Z') * 1000 + 123)
    expect(Object.fromEntries(first?.changes[0]?.columns ?? [])).toEqual({
      id: '6f1c',
      drop_id: '7',
      idempotency_key: "it's a key",
      slot: null,
      expires_at: '2026-10-28 12:00:10.123456+00',
    })
    expect(first?.changes[1]).toMatchObject({ table: 'drop_stock', kind: 'UPDATE' })
    expect(second?.changes.map((change) => [change.table, change.kind])).toEqual([
      ['reservations', 'UPDATE'],
      ['payments', 'DELETE'],
    ])
    expect(second?.changes[0]?.columns.get('id')).toBe('6f1d')
  })

  it('reads the words that mark the sections of an update as part of a quoted value', () => {
    const [transaction] = decodeTransactions([
      'BEGIN 7',
      "table public.reservations: INSERT: id[uuid]:'a' idempotency_key[text]:'x new-tuple: status[text]:''confirmed''' status[reservation_status]:'held'",
      'COMMIT 7 (at 2026-10-28 12:00:00+00)',
    ])

    expect(Object.fromEntries(transaction?.changes[0]?.columns ?? [])).toEqual({
      id: 'a',
      idempotency_key: "x new-tuple: status[text]:'confirmed'",
      status: 'held',
    })
  })

  it('reads a quoted value that spans lines', () => {
    const [transaction] = decodeTransactions([
      'BEGIN 7',
      "table public.reservations: INSERT: id[uuid]:'a' idempotency_key[text]:'first\nsecond' status[reservation_status]:'held'",
      'COMMIT 7 (at 2026-10-28 12:00:00+00)',
    ])

    expect(transaction?.changes[0]?.columns.get('idempotency_key')).toBe('first\nsecond')
  })

  it('reads a truncate and passes over logical messages instead of failing the whole check', () => {
    const [transaction] = decodeTransactions([
      'BEGIN 8',
      'message: transactional: 1 prefix: lab, sz: 2 content:hi',
      'table public.reservations, public.payments: TRUNCATE: cascade',
      'COMMIT 8 (at 2026-10-28 12:00:00+00)',
    ])

    expect(transaction?.changes).toEqual([
      { table: 'reservations', kind: 'TRUNCATE', columns: new Map() },
      { table: 'payments', kind: 'TRUNCATE', columns: new Map() },
    ])
  })

  it('refuses a transaction that begins while another is still open, instead of dropping the first', () => {
    expect(() => decodeTransactions(['BEGIN 5', 'BEGIN 6', 'COMMIT 6 (at 2026-10-28 12:00:00+00)'])).toThrow('transaction 5 never committed before BEGIN 6')
  })

  it('refuses a stream that is cut in the middle of a transaction', () => {
    expect(() => decodeTransactions(stream.slice(0, 3))).toThrow('transaction 901 never committed')
  })

  it.each([
    ['2026-10-28 12:00:10.123456+00', '2026-10-28T12:00:10.123Z', 456],
    ['2026-10-28 14:00:10+02', '2026-10-28T12:00:10.000Z', 0],
    ['2026-10-28 06:30:10.5-05:30', '2026-10-28T12:00:10.500Z', 0],
  ])('reads the timestamp %s to the microsecond', (text, iso, micros) => {
    expect(parseMicros(text)).toBe(Date.parse(iso) * 1000 + micros)
  })
})
