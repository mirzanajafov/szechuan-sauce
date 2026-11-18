import type { JoinAnswer, PollAnswer, PurchaseAnswer, StatusAnswer } from '@szechuan/contracts'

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

export const joinStatusOf: Record<JoinAnswer['outcome'], number> = {
  joined: 201,
  refused: 403,
  not_open: 409,
  ended: 409,
  capped: 403,
  rate_limited: 429,
  busy: 503,
}

export const roomStatusOf: Record<StatusAnswer['outcome'], number> = {
  admitted: 200,
  lapsed: 409,
  sold_out: 409,
  waiting: 200,
  too_early: 429,
  refused: 403,
  ended: 409,
  busy: 503,
}
