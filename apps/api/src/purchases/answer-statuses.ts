import type { PurchaseAnswer } from '@szechuan/contracts'

export const statusOf: Record<PurchaseAnswer['outcome'], number> = {
  held: 201,
  replay: 200,
  already_reserved: 409,
  sold_out: 409,
  ended: 409,
  not_started: 409,
  queued: 202,
  not_admitted: 403,
  rate_limited: 429,
  busy: 503,
}
