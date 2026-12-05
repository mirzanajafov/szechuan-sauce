import { Injectable, UnauthorizedException } from '@nestjs/common'
import type { JoinAnswer, StatusAnswer, TicketRefusal } from '@szechuan/contracts'
import { Redis } from 'ioredis'
import type { ConfiguredDrop } from '../drops/drop-configs.ts'
import { joinCapKey, RateLimits } from '../limits/rate-limits.ts'
import type { SessionClaims } from '../sessions/session-tokens.ts'
import { SessionsRepository } from '../sessions/sessions.repository.ts'
import { SignedTokens } from '../tokens/signed-tokens.ts'
import { Admissions } from './admissions.ts'
import { defineRoomScripts, expireAtOf, roomKeys } from './line-scripts.ts'
import { admitForMs, countedAfterExpiryMs } from './room-admissions.ts'
import { OrderKeys } from './order-keys.ts'
import { ProofOfWork } from './proof-of-work.ts'

const purpose = 'ticket'
const soldOutPollMs = admitForMs / 2
const wavesSpreadOverMs = 1500

export const drawSoldOutPollMs = (random: () => number) => soldOutPollMs + Math.floor(random() * wavesSpreadOverMs)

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

@Injectable()
export class RoomLine {
  constructor(
    private readonly redis: Redis,
    private readonly tokens: SignedTokens,
    private readonly proofOfWork: ProofOfWork,
    private readonly orderKeys: OrderKeys,
    private readonly sessions: SessionsRepository,
    private readonly admissions: Admissions,
    private readonly limits: RateLimits,
  ) {
    defineRoomScripts(redis)
  }

  async requireActive(session: SessionClaims): Promise<void> {
    if (!(await this.sessions.isActive(session.sessionId))) throw new UnauthorizedException('the session was revoked')
  }

  async join(drop: RoomDrop, session: SessionClaims, address: string, challenge: string, solution: unknown, receivedAt: number): Promise<JoinAnswer> {
    const checkedAt = Date.now()
    if (checkedAt >= drop.endsAt.getTime()) return { outcome: 'ended' }
    if (receivedAt < drop.opensAt.getTime()) return { outcome: 'not_open', opensAt: drop.opensAt.toISOString() }
    const limited = await this.limits.join(session.accountId)
    if (limited) return limited
    const refusal = this.proofOfWork.refusal(challenge, solution, session, drop.id, checkedAt)
    if (refusal) return { outcome: 'refused', reason: refusal }
    await this.requireActive(session)
    const key = this.orderKeys.keyOf(drop, session.accountId, receivedAt)
    const { line, cursor, stragglers, arrivals } = roomKeys(drop.id)
    const cap = joinCapKey(drop.id, this.capSubject({ address, accountId: session.accountId }))
    const kept = await this.redis.joinLine(
      line,
      cursor,
      stragglers,
      cap,
      arrivals,
      String(key),
      session.accountId,
      expireAtOf(drop),
      String(this.limits.joinCap),
    )
    if (kept === null) return { outcome: 'capped' }
    const ticket = this.tokens.sign(purpose, {
      drop: drop.id,
      account: session.accountId,
      session: session.sessionId,
      key: Number(kept),
      issuedAt: receivedAt,
    })
    return { outcome: 'joined', ticket }
  }

  protected capSubject(joiner: { address: string; accountId: string }): string {
    return joiner.address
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
      String(drop.admissionRate),
      expireAtOf(drop),
      String(soldOutPollMs),
      String(drawSoldOutPollMs(Math.random)),
      String(countedAfterExpiryMs),
    )
    switch (reply[0]) {
      case 'admitted': {
        await this.requireActive(session)
        const exp = reply[1]
        return { outcome: 'admitted', admission: this.admissions.sign(drop.id, session, exp), expiresAt: new Date(exp).toISOString() }
      }
      case 'lapsed':
        return { outcome: 'lapsed' }
      case 'sold_out':
        return { outcome: 'sold_out', final: true }
      case 'sold_out_for_now':
        return { outcome: 'sold_out', final: false, ahead: reply[1], retryAfterMs: reply[2] }
      case 'ended':
        return { outcome: 'ended' }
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
