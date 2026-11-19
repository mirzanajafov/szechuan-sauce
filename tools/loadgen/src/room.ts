import { type IssuedChallenge, issuedChallenge, joinAnswer, statusAnswer } from '@szechuan/contracts'
import { solve } from '@szechuan/pow'
import { sleepUntil } from './clock.ts'
import type { Random } from './random.ts'
import type { Client, Recorder, RequestType } from './records.ts'
import { maxRetries, retryAfterOf, retryAt, transient, untilAnswered } from './retries.ts'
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
  mintChallenge?: () => IssuedChallenge
}

export interface Admitted {
  admission: string
  admittedAt: number
}

const ticketOf = (body: unknown): string | undefined => {
  const answer = joinAnswer(body)
  return answer?.outcome === 'joined' ? answer.ticket : undefined
}

export function solved(
  { challenge, difficulty }: IssuedChallenge,
  issuedAt: number,
  solveTimes: SolveTimes,
  random: Random,
): { solution: number[]; solvedAt: number } {
  if (difficulty > labPowDifficulty) {
    throw new Error(`the API asked for ${String(difficulty)} bits of proof of work, and the lab solves at most ${String(labPowDifficulty)}`)
  }
  const { solution } = solve(challenge, difficulty)
  return { solution, solvedAt: issuedAt + (difficulty === 0 ? 0 : drawSolveMs(solveTimes, random)) }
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

  const minted = async (mint: () => IssuedChallenge) => {
    await sleepUntil(arrivesAt)
    return { value: mint(), issuedAt: arrivesAt }
  }
  const requested = async () => {
    const answered = await untilAnswered(random, arrivesAt, (at) => sendAt(at, 'challenge'), issuedChallenge)
    return answered && { value: answered.value, issuedAt: answered.record.endedAt }
  }

  const issued = visitor.mintChallenge ? await minted(visitor.mintChallenge) : await requested()
  if (!issued) return undefined
  const { challenge } = issued.value
  const { solution, solvedAt } = solved(issued.value, issued.issuedAt, visitor.solveTimes, random)
  const joined = await untilAnswered(random, solvedAt, (at) => sendAt(at, 'join', {}, { challenge, solution }), ticketOf)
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
