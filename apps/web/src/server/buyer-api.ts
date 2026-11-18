import {
  type CancelAnswer,
  cancelAnswer,
  createdSession,
  type IssuedChallenge,
  issuedChallenge,
  type JoinAnswer,
  joinAnswer,
  type PayAnswer,
  payAnswer,
  type PurchaseAnswer,
  purchaseAnswer,
  type RateLimited,
  type StatusAnswer,
  statusAnswer,
  waitAnswer,
} from '@szechuan/contracts'
import type { ApiAnswer, ApiClient } from './api-client.ts'

export type Wait = RateLimited | { outcome: 'busy'; retryAfterMs: number }

export interface SignedOut {
  outcome: 'signed_out'
}

export type SignUp = { outcome: 'created'; token: string } | Wait

export type Challenge = { outcome: 'issued'; challenge: IssuedChallenge } | { outcome: 'closed' } | Wait | SignedOut

export interface Buyer {
  token: string
  address: string | undefined
}

const signedOut: SignedOut = { outcome: 'signed_out' }

function failed(what: string, { status, body }: ApiAnswer): Error {
  return new Error(`the API answered ${what} with ${String(status)} ${JSON.stringify(body)}`)
}

function read<T>(what: string, answer: ApiAnswer, parse: (body: unknown) => T | undefined): T | SignedOut {
  if (answer.status === 401) return signedOut
  const parsed = parse(answer.body)
  if (parsed === undefined) throw failed(what, answer)
  return parsed
}

const authorized = ({ token, address }: Buyer, headers: Record<string, string> = {}) => ({ address, headers: { ...headers, authorization: `Bearer ${token}` } })

export async function signUp(api: ApiClient, address: string | undefined): Promise<SignUp> {
  const answer = await api.send('POST', '/sessions', { address })
  const session = answer.status === 201 ? createdSession(answer.body) : undefined
  if (session) return { outcome: 'created', token: session.token }
  const wait = waitAnswer(answer.body)
  if (wait) return wait
  throw failed('a sign-up', answer)
}

export async function takeChallenge(api: ApiClient, buyer: Buyer, dropId: number): Promise<Challenge> {
  const answer = await api.send('POST', `/drops/${String(dropId)}/room/challenge`, authorized(buyer))
  if (answer.status === 401) return signedOut
  if (answer.status === 409) return { outcome: 'closed' }
  const challenge = issuedChallenge(answer.body)
  if (challenge) return { outcome: 'issued', challenge }
  const wait = waitAnswer(answer.body)
  if (wait) return wait
  throw failed('a challenge', answer)
}

export async function joinLine(api: ApiClient, buyer: Buyer, dropId: number, challenge: string, solution: readonly number[]): Promise<JoinAnswer | SignedOut> {
  const answer = await api.send('POST', `/drops/${String(dropId)}/room/join`, { ...authorized(buyer), body: { challenge, solution } })
  return read('a join', answer, joinAnswer)
}

export async function checkLine(api: ApiClient, buyer: Buyer, dropId: number, ticket: string): Promise<StatusAnswer | SignedOut> {
  const answer = await api.send('GET', `/drops/${String(dropId)}/room/status`, authorized(buyer, { ticket }))
  return read('a place in line', answer, statusAnswer)
}

export async function buy(api: ApiClient, buyer: Buyer, dropId: number, key: string, admission: string | undefined): Promise<PurchaseAnswer | SignedOut> {
  const answer = await api.send(
    'POST',
    `/drops/${String(dropId)}/purchase`,
    authorized(buyer, { 'idempotency-key': key, ...(admission !== undefined && { admission }) }),
  )
  return read('a purchase', answer, purchaseAnswer)
}

export async function checkPurchase(api: ApiClient, buyer: Buyer, requestId: number): Promise<PurchaseAnswer | SignedOut> {
  const answer = await api.send('GET', `/purchase-requests/${String(requestId)}`, authorized(buyer))
  return read('a queued purchase', answer, purchaseAnswer)
}

export async function pay(api: ApiClient, buyer: Buyer, reservationId: string, key: string): Promise<PayAnswer | SignedOut> {
  const answer = await api.send('POST', `/reservations/${reservationId}/pay`, authorized(buyer, { 'idempotency-key': key }))
  return read('a payment', answer, payAnswer)
}

export async function cancel(api: ApiClient, buyer: Buyer, reservationId: string): Promise<CancelAnswer | SignedOut> {
  const answer = await api.send('POST', `/reservations/${reservationId}/cancel`, authorized(buyer))
  return read('a cancel', answer, cancelAnswer)
}
