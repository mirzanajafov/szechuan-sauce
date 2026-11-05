import type { PollAnswer, PurchaseAnswer } from '@szechuan/contracts'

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

export const pollStatusOf: Record<PollAnswer['outcome'], number> = {
  held: 200,
  sold_out: 200,
  queued: 202,
}
