import type { IssuedChallenge } from '@szechuan/contracts'
import { solve } from '@szechuan/pow'
import { statusAnswer } from './answers.ts'
import { now, sleepUntil } from './clock.ts'
import { fields } from './json.ts'
import type { Random } from './random.ts'
import type { Recorder, RequestType } from './records.ts'
import { maxRetries, retryAt } from './retries.ts'
import { drawSolveMs, type SolveTimes } from './solve-times.ts'

export interface RoomVisitor {
  buyer: number
  dropId: number
  arrivesAt: number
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
  return answer?.outcome === 'refused' || answer?.outcome === 'not_open' || answer?.outcome === 'ended' ? false : undefined
}

function retryAfterOf(body: unknown): number | undefined {
  const answer = fields(body)
  return answer?.outcome === 'busy' && typeof answer.retryAfterMs === 'number' ? answer.retryAfterMs : undefined
}

async function untilAnswered<T>(
  random: Random,
  firstAt: number,
  ask: (at: number) => Promise<{ answer: unknown }>,
  read: (body: unknown) => T | undefined,
): Promise<T | undefined> {
  let at = firstAt
  for (let failures = 1; ; failures += 1) {
    const { answer } = await ask(at)
    const understood = read(answer)
    if (understood !== undefined || failures > maxRetries) return understood
    at = retryAt(random, failures, retryAfterOf(answer))
  }
}

export async function enterTheRoom(visitor: RoomVisitor, recorder: Recorder, authorization: string): Promise<string | undefined> {
  const { buyer, dropId, arrivesAt, endsAt, random } = visitor
  const room = `/drops/${String(dropId)}/room`
  const sendAt = async (at: number, type: RequestType, headers: Record<string, string> = {}, body?: object) => {
    await sleepUntil(at)
    return recorder.send(
      buyer,
      type,
      null,
      {
        method: type === 'status' ? 'GET' : 'POST',
        path: `${room}/${type}`,
        headers: { authorization, ...headers, ...(body && { 'content-type': 'application/json' }) },
        ...(body && { body: JSON.stringify(body) }),
      },
      at,
    )
  }

  const challenge = await untilAnswered(random, arrivesAt, (at) => sendAt(at, 'challenge'), issued)
  if (!challenge) return undefined
  const solvingFrom = now()
  const { solution } = solve(challenge.challenge, challenge.difficulty)
  const joinAt = solvingFrom + drawSolveMs(visitor.solveTimes, random)
  const ticket = await untilAnswered(random, joinAt, (at) => sendAt(at, 'join', {}, { challenge: challenge.challenge, solution }), ticketOf)
  if (!ticket) return undefined

  let at = now()
  let failures = 0
  while (at < endsAt) {
    const status = statusAnswer((await sendAt(at, 'status', { ticket })).answer)
    if (status?.outcome === 'admitted') return status.admission
    if (status?.outcome === 'waiting' || status?.outcome === 'too_early') {
      failures = 0
      at = now() + status.retryAfterMs
      continue
    }
    if (status !== undefined && status.outcome !== 'busy') return undefined
    failures += 1
    if (failures > maxRetries) return undefined
    at = retryAt(random, failures, status?.retryAfterMs)
  }
  return undefined
}
