import type { IssuedChallenge, StatusAnswer } from '@szechuan/contracts'
import { solve } from '@szechuan/pow'
import { now, sleepUntil } from './clock.ts'
import { fields } from './json.ts'
import type { Random } from './random.ts'
import type { Recorder, RequestType } from './records.ts'
import { maxRetries, retryAt } from './retries.ts'
import { drawSolveMs, type SolveTimes } from './solve-times.ts'

export interface RoomVisitor {
  buyer: number
  dropId: number
  endsAt: number
  random: Random
  solveTimes: SolveTimes
}

function issued(body: unknown): IssuedChallenge | undefined {
  const answer = fields(body)
  const { challenge, difficulty, expiresAt } = answer ?? {}
  return typeof challenge === 'string' && typeof difficulty === 'number' && typeof expiresAt === 'string' ? { challenge, difficulty, expiresAt } : undefined
}

function ticketOf(body: unknown): string | false | undefined {
  const answer = fields(body)
  if (answer?.outcome === 'joined' && typeof answer.ticket === 'string') return answer.ticket
  return answer?.outcome === 'refused' || answer?.outcome === 'ended' ? false : undefined
}

function waited(body: unknown): StatusAnswer | undefined {
  const answer = fields(body)
  switch (answer?.outcome) {
    case 'admitted':
      return typeof answer.admission === 'string' && typeof answer.expiresAt === 'string'
        ? { outcome: 'admitted', admission: answer.admission, expiresAt: answer.expiresAt }
        : undefined
    case 'waiting':
      return typeof answer.ahead === 'number' && typeof answer.retryAfterMs === 'number'
        ? { outcome: 'waiting', ahead: answer.ahead, retryAfterMs: answer.retryAfterMs }
        : undefined
    case 'too_early':
      return typeof answer.retryAfterMs === 'number' ? { outcome: 'too_early', retryAfterMs: answer.retryAfterMs } : undefined
    case 'sold_out':
      return { outcome: 'sold_out', final: true }
    case 'lapsed':
    case 'ended':
      return { outcome: answer.outcome }
    default:
      return undefined
  }
}

async function untilAnswered<T>(random: Random, ask: () => Promise<{ answer: unknown }>, read: (body: unknown) => T | undefined): Promise<T | undefined> {
  for (let failures = 0; failures <= maxRetries; failures += 1) {
    if (failures > 0) await sleepUntil(retryAt(random, failures))
    const answer = read((await ask()).answer)
    if (answer !== undefined) return answer
  }
  return undefined
}

export async function enterTheRoom(visitor: RoomVisitor, recorder: Recorder, authorization: string): Promise<string | undefined> {
  const { buyer, dropId, endsAt, random } = visitor
  const room = `/drops/${String(dropId)}/room`
  const send = (type: RequestType, path: string, headers: Record<string, string> = {}, body?: object) =>
    recorder.send(
      buyer,
      type,
      null,
      {
        method: type === 'status' ? 'GET' : 'POST',
        path: `${room}/${path}`,
        headers: { authorization, ...headers, ...(body && { 'content-type': 'application/json' }) },
        ...(body && { body: JSON.stringify(body) }),
      },
      now(),
    )

  const challenge = await untilAnswered(random, () => send('challenge', 'challenge'), issued)
  if (!challenge) return undefined
  const solvingFrom = now()
  const { solution } = solve(challenge.challenge, challenge.difficulty)
  await sleepUntil(solvingFrom + drawSolveMs(visitor.solveTimes, random))
  const ticket = await untilAnswered(random, () => send('join', 'join', {}, { challenge: challenge.challenge, solution }), ticketOf)
  if (!ticket) return undefined

  let failures = 0
  while (now() < endsAt) {
    const status = waited((await send('status', 'status', { ticket })).answer)
    if (status === undefined) {
      failures += 1
      if (failures > maxRetries) return undefined
      await sleepUntil(retryAt(random, failures))
      continue
    }
    failures = 0
    if (status.outcome === 'admitted') return status.admission
    if (status.outcome !== 'waiting' && status.outcome !== 'too_early') return undefined
    await sleepUntil(now() + status.retryAfterMs)
  }
  return undefined
}
