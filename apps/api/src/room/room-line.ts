import type { JoinAnswer, StatusAnswer, TicketRefusal } from '@szechuan/contracts'
import type { Redis } from 'ioredis'
import type { ConfiguredDrop } from '../drops/drop-configs.ts'
import type { SessionClaims } from '../sessions/session-tokens.ts'
import type { SignedTokens } from '../tokens/signed-tokens.ts'
import type { Admissions } from './admissions.ts'
import { defineRoomScripts, roomKeys } from './line-scripts.ts'
import type { OrderKeys } from './order-keys.ts'
import type { ProofOfWork } from './proof-of-work.ts'

const purpose = 'ticket'

export type RoomDrop = ConfiguredDrop & { room: true; admissionRate: number }

export const hasRoom = (drop: ConfiguredDrop): drop is RoomDrop => drop.room && drop.admissionRate !== null

interface TicketClaims {
  drop: number
  account: string
  session: string
  key: number
}

function ticketClaimsOf(value: object | undefined): TicketClaims | undefined {
  if (!value || !('drop' in value) || !('account' in value) || !('session' in value) || !('key' in value)) return undefined
  const { drop, account, session, key } = value
  if (typeof drop !== 'number' || typeof account !== 'string' || typeof session !== 'string' || typeof key !== 'number') return undefined
  return { drop, account, session, key }
}

export class RoomLine {
  constructor(
    private readonly redis: Redis,
    private readonly tokens: SignedTokens,
    private readonly proofOfWork: ProofOfWork,
    private readonly orderKeys: OrderKeys,
    private readonly admissions: Admissions,
  ) {
    defineRoomScripts(redis)
  }

  async join(drop: RoomDrop, session: SessionClaims, challenge: string, solution: unknown, receivedAt = Date.now()): Promise<JoinAnswer> {
    if (receivedAt >= drop.endsAt.getTime()) return { outcome: 'ended' }
    const refusal = this.proofOfWork.refusal(challenge, solution, session, drop.id, receivedAt)
    if (refusal) return { outcome: 'refused', reason: refusal }
    const key = this.orderKeys.keyOf(drop.id, session.accountId, drop.startsAt.getTime(), receivedAt)
    const { line, cursor, stragglers } = roomKeys(drop.id)
    const kept = Number(await this.redis.joinLine(line, cursor, stragglers, String(key), session.accountId))
    const ticket = this.tokens.sign(purpose, {
      drop: drop.id,
      account: session.accountId,
      session: session.sessionId,
      key: kept,
      issuedAt: receivedAt,
    })
    return { outcome: 'joined', ticket }
  }

  async status(drop: RoomDrop, session: SessionClaims, ticket: string, now = Date.now()): Promise<StatusAnswer> {
    const checked = this.checkedTicket(drop, session, ticket)
    if (typeof checked === 'string') return { outcome: 'refused', reason: checked }
    if (now >= drop.endsAt.getTime()) return { outcome: 'ended' }
    const { line, polled, outstanding, cursor, stragglers, supply } = roomKeys(drop.id)
    const reply = await this.redis.lineStatus(
      line,
      polled,
      outstanding,
      cursor,
      stragglers,
      supply,
      String(checked.key),
      session.accountId,
      String(now),
      String(drop.admissionRate),
    )
    switch (reply[0]) {
      case 'admitted': {
        const exp = reply[1]
        return { outcome: 'admitted', admission: this.admissions.sign(drop.id, session, exp), expiresAt: new Date(exp).toISOString() }
      }
      case 'lapsed':
        return { outcome: 'lapsed' }
      case 'sold_out':
        return { outcome: 'sold_out', final: true }
      case 'too_early':
        return { outcome: 'too_early', retryAfterMs: reply[1] }
      case 'waiting':
        return { outcome: 'waiting', ahead: reply[1], retryAfterMs: reply[2] }
    }
  }

  private checkedTicket(drop: RoomDrop, session: SessionClaims, ticket: string): TicketClaims | TicketRefusal {
    const claims = ticketClaimsOf(this.tokens.verify(purpose, ticket))
    if (!claims) return 'not a ticket'
    if (claims.account !== session.accountId || claims.session !== session.sessionId) return 'for another session'
    if (claims.drop !== drop.id) return 'for another drop'
    return claims
  }
}
