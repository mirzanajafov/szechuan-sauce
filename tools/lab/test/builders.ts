import type { RequestRecord } from '@szechuan/loadgen'

export function aHold(buyer: number) {
  return {
    outcome: 'held',
    reservation: {
      id: `r${String(buyer)}`,
      status: 'held',
      idempotencyKey: `buyer-${String(buyer)}-key-1`,
      expiresAt: '2026-10-30T12:00:10.000Z',
      confirmedAt: null,
    },
  }
}

export function aRecord(overrides: Partial<RequestRecord> = {}): RequestRecord {
  const buyer = overrides.buyer ?? 1
  return {
    buyer,
    type: 'purchase',
    key: `buyer-${String(buyer)}-key-1`,
    scheduledAt: 0,
    sentAt: 0,
    leftQueueAt: 0,
    endedAt: 10,
    delivery: 'answered',
    status: 201,
    answer: aHold(buyer),
    late: null,
    ...overrides,
  }
}

export function notStarted(buyer: number, overrides: Partial<RequestRecord> = {}): RequestRecord {
  return aRecord({ buyer, status: 409, answer: { outcome: 'not_started', startsAt: '2026-10-30T12:00:00.000Z' }, ...overrides })
}

export function soldOut(buyer: number, final: boolean, overrides: Partial<RequestRecord> = {}): RequestRecord {
  return aRecord({ buyer, status: 409, answer: { outcome: 'sold_out', final }, ...overrides })
}
