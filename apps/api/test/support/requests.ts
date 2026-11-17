import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import type { CancelAnswer, PollAnswer, PurchaseAnswer } from '@szechuan/contracts'
import { type SessionClaims, SessionTokens } from '../../src/sessions/session-tokens.ts'
import { SignedTokens } from '../../src/tokens/signed-tokens.ts'
import { sessionKeys } from './builders.ts'

const tokens = new SessionTokens(new SignedTokens(sessionKeys))

export function signed(buyer: SessionClaims): string {
  return tokens.sign(buyer)
}

export async function purchase(
  app: NestFastifyApplication,
  dropId: number,
  buyer: SessionClaims,
  key = 'key-00000001',
  authorization = `Bearer ${signed(buyer)}`,
) {
  const response = await app.inject({ method: 'POST', url: `/drops/${String(dropId)}/purchase`, headers: { authorization, 'idempotency-key': key } })
  return { status: response.statusCode, answer: response.json<PurchaseAnswer>(), retryAfter: response.headers['retry-after'] }
}

export async function poll(app: NestFastifyApplication, requestId: string, buyer: SessionClaims) {
  const response = await app.inject({ method: 'GET', url: `/purchase-requests/${requestId}`, headers: { authorization: `Bearer ${signed(buyer)}` } })
  return { status: response.statusCode, answer: response.json<PollAnswer>() }
}

export async function cancel(app: NestFastifyApplication, reservationId: string, buyer: SessionClaims) {
  const response = await app.inject({ method: 'POST', url: `/reservations/${reservationId}/cancel`, headers: { authorization: `Bearer ${signed(buyer)}` } })
  return { status: response.statusCode, answer: response.json<CancelAnswer>() }
}
