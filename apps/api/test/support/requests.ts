import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import type { CancelAnswer, IssuedChallenge, JoinAnswer, PollAnswer, PurchaseAnswer, StatusAnswer } from '@szechuan/contracts'
import { solve } from '@szechuan/pow'
import type { SessionClaims } from '../../src/sessions/session-tokens.ts'
import { sessionTokens } from './builders.ts'

const tokens = sessionTokens()

export function signed(buyer: SessionClaims): string {
  return tokens.sign(buyer)
}

export const bearer = (buyer: SessionClaims) => ({ authorization: `Bearer ${signed(buyer)}` })

export async function solvedChallenge(app: NestFastifyApplication, dropId: number, buyer: SessionClaims) {
  const response = await app.inject({ method: 'POST', url: `/drops/${String(dropId)}/room/challenge`, headers: bearer(buyer) })
  const { challenge, difficulty } = response.json<IssuedChallenge>()
  return { challenge, solution: solve(challenge, difficulty).solution }
}

export async function joinLine(app: NestFastifyApplication, dropId: number, buyer: SessionClaims, body?: object) {
  const response = await app.inject({
    method: 'POST',
    url: `/drops/${String(dropId)}/room/join`,
    headers: bearer(buyer),
    payload: body ?? (await solvedChallenge(app, dropId, buyer)),
  })
  return { status: response.statusCode, answer: response.json<JoinAnswer>() }
}

export async function joinedTicket(app: NestFastifyApplication, dropId: number, buyer: SessionClaims): Promise<string> {
  const { answer } = await joinLine(app, dropId, buyer)
  if (answer.outcome !== 'joined') throw new Error(`the join was answered ${answer.outcome}`)
  return answer.ticket
}

export async function lineStatus(app: NestFastifyApplication, dropId: number, buyer: SessionClaims, ticket: string) {
  const response = await app.inject({ method: 'GET', url: `/drops/${String(dropId)}/room/status`, headers: { ...bearer(buyer), ticket } })
  return { status: response.statusCode, answer: response.json<StatusAnswer>(), retryAfter: response.headers['retry-after'] }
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
