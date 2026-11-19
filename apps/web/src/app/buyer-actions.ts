'use server'

import type { CancelAnswer, JoinAnswer, PayAnswer, PurchaseAnswer, StatusAnswer, Wait } from '@szechuan/contracts'
import { cookies, headers } from 'next/headers'
import { apiClient } from '../server/api-client.ts'
import * as api from '../server/buyer-api.ts'
import { idempotencyKeyOf, idOf, requestIdOf, reservationIdOf, solutionOf, tokenOf } from '../server/buyer-arguments.ts'
import { sessionCookie, sessionCookieName } from '../server/session-cookie.ts'
import { visitorAddress } from '../server/visitor-address.ts'

export type JoinedAsBuyer = { outcome: 'joined' } | Wait

async function asBuyer<T extends { outcome: string }>(act: (buyer: api.Buyer) => Promise<T | api.SignedOut>): Promise<T | api.SignedOut> {
  const store = await cookies()
  const token = store.get(sessionCookieName)?.value
  if (token === undefined) return { outcome: 'signed_out' }
  const answer = await act({ token, address: visitorAddress(await headers()) })
  if (answer.outcome === 'signed_out') store.delete(sessionCookieName)
  return answer
}

export async function joinAsBuyer(): Promise<JoinedAsBuyer> {
  const store = await cookies()
  if (store.has(sessionCookieName)) return { outcome: 'joined' }
  const answer = await api.signUp(apiClient(), visitorAddress(await headers()))
  if (answer.outcome !== 'created') return answer
  store.set(sessionCookie(answer.token))
  return { outcome: 'joined' }
}

export async function takeChallenge(dropId: unknown): Promise<api.Challenge> {
  const drop = idOf(dropId, 'drop id')
  return asBuyer((buyer) => api.takeChallenge(apiClient(), buyer, drop))
}

export async function joinLine(dropId: unknown, challenge: unknown, solution: unknown): Promise<JoinAnswer | api.SignedOut> {
  const drop = idOf(dropId, 'drop id')
  const issued = tokenOf(challenge, 'challenge')
  const solved = solutionOf(solution)
  return asBuyer((buyer) => api.joinLine(apiClient(), buyer, drop, issued, solved))
}

export async function checkLine(dropId: unknown, ticket: unknown): Promise<StatusAnswer | api.SignedOut> {
  const drop = idOf(dropId, 'drop id')
  const held = tokenOf(ticket, 'ticket')
  return asBuyer((buyer) => api.checkLine(apiClient(), buyer, drop, held))
}

export async function buy(dropId: unknown, key: unknown, admission: unknown): Promise<PurchaseAnswer | api.SignedOut> {
  const drop = idOf(dropId, 'drop id')
  const idempotencyKey = idempotencyKeyOf(key)
  const admitted = admission === undefined ? undefined : tokenOf(admission, 'admission')
  return asBuyer((buyer) => api.buy(apiClient(), buyer, drop, idempotencyKey, admitted))
}

export async function checkPurchase(requestId: unknown): Promise<PurchaseAnswer | api.SignedOut> {
  const request = requestIdOf(requestId)
  return asBuyer((buyer) => api.checkPurchase(apiClient(), buyer, request))
}

export async function pay(reservationId: unknown, key: unknown): Promise<PayAnswer | api.SignedOut> {
  const reservation = reservationIdOf(reservationId)
  const idempotencyKey = idempotencyKeyOf(key)
  return asBuyer((buyer) => api.pay(apiClient(), buyer, reservation, idempotencyKey))
}

export async function cancel(reservationId: unknown): Promise<CancelAnswer | api.SignedOut> {
  const reservation = reservationIdOf(reservationId)
  return asBuyer((buyer) => api.cancel(apiClient(), buyer, reservation))
}
