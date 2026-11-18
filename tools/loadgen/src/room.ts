import { solve } from '@szechuan/pow'
import { issuedChallenge, joinAnswer, statusAnswer } from './answers.ts'
import { sleepUntil } from './clock.ts'
import { fields } from './json.ts'
import type { Random } from './random.ts'
import type { Client, Recorder, RequestRecord, RequestType } from './records.ts'
import { maxRetries, retryAt } from './retries.ts'
import { drawSolveMs, type SolveTimes } from './solve-times.ts'

export const labPowDifficulty = 1

export interface RoomVisitor {
  buyer: number
  client: Client
  dropId: number
  arrivesAt: number
  endsAt: number
  random: Random
  solveTimes: SolveTimes
}

export interface Admitted {
  admission: string
  admittedAt: number
}

function transient(record: RequestRecord): boolean {
  return record.delivery !== 'answered' || record.status === 429 || (record.status ?? 0) >= 500
}

function retryAfterOf(body: unknown): number | undefined {
  const answer = fields(body)
  return (answer?.outcome === 'busy' || answer?.outcome === 'rate_limited') && typeof answer.retryAfterMs === 'number' ? answer.retryAfterMs : undefined
}

async function untilAnswered<T>(
  random: Random,
  firstAt: number,
  ask: (at: number) => Promise<RequestRecord>,
  read: (body: unknown) => T | undefined,
): Promise<{ value: T; record: RequestRecord } | undefined> {
  let at = firstAt
  for (let failures = 1; ; failures += 1) {
    const record = await ask(at)
    const value = read(record.answer)
    if (value !== undefined) return { value, record }
    if (!transient(record) || failures > maxRetries) return undefined
    at = retryAt(random, failures, retryAfterOf(record.answer), record.endedAt)
  }
}

const ticketOf = (body: unknown): string | undefined => {
  const answer = joinAnswer(body)
  return answer?.outcome === 'joined' ? answer.ticket : undefined
}

export async function enterTheRoom(visitor: RoomVisitor, recorder: Recorder, authorization: string): Promise<Admitted | undefined> {
  const { buyer, client, dropId, arrivesAt, endsAt, random } = visitor
  const room = `/drops/${String(dropId)}/room`
  const sendAt = async (at: number, type: RequestType, headers: Record<string, string> = {}, body?: object) => {
    await sleepUntil(at)
    return recorder.send(
      { buyer, client },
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

  const issued = await untilAnswered(random, arrivesAt, (at) => sendAt(at, 'challenge'), issuedChallenge)
  if (!issued) return undefined
  const { challenge, difficulty } = issued.value
  if (difficulty > labPowDifficulty) {
    throw new Error(`the API asked for ${String(difficulty)} bits of proof of work, and the lab solves at most ${String(labPowDifficulty)}`)
  }
  const { solution } = solve(challenge, difficulty)
  const joinAt = issued.record.endedAt + (difficulty === 0 ? 0 : drawSolveMs(visitor.solveTimes, random))
  const joined = await untilAnswered(random, joinAt, (at) => sendAt(at, 'join', {}, { challenge, solution }), ticketOf)
  if (!joined) return undefined

  let at = joined.record.endedAt
  let failures = 0
  while (at < endsAt) {
    const record = await sendAt(at, 'status', { ticket: joined.value })
    const status = statusAnswer(record.answer)
    if (status?.outcome === 'admitted') return { admission: status.admission, admittedAt: record.endedAt }
    if (status?.outcome === 'waiting' || status?.outcome === 'too_early') {
      failures = 0
      at = record.endedAt + status.retryAfterMs
      continue
    }
    failures += 1
    if (!transient(record) || failures > maxRetries) return undefined
    at = retryAt(random, failures, retryAfterOf(record.answer), record.endedAt)
  }
  return undefined
}
