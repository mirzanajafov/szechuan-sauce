import { Logger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import type { IssuedChallenge } from '@szechuan/contracts'
import { solve } from '@szechuan/pow'
import { beforeAll, describe, expect, it } from 'vitest'
import { AppModule } from '../src/app.module.ts'
import { createApp } from '../src/bootstrap.ts'
import { DropsRepository } from '../src/drops/drops.repository.ts'
import { ProofOfWork } from '../src/room/proof-of-work.ts'
import type { SessionClaims } from '../src/sessions/session-tokens.ts'
import { aDrop, apiConfig, sessionTokens } from './support/builders.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'

let db: TestDatabase
let app: NestFastifyApplication
let dropId: number
let roomless: number

beforeAll(async () => {
  Logger.overrideLogger(false)
  db = await createTestDatabase()
  return () => db.drop()
})

beforeAll(async () => {
  app = await createApp(AppModule.register(apiConfig(db.url)))
  await app.init()
  dropId = await app.get(DropsRepository).create(aDrop({ room: true, admissionRate: 100 }))
  roomless = await app.get(DropsRepository).create(aDrop())
  return () => app.close()
})

async function aSession(): Promise<{ claims: SessionClaims; authorization: string }> {
  const { token } = (await app.inject({ method: 'POST', url: '/sessions' })).json<{ token: string }>()
  const claims = sessionTokens().verify(token)
  if (!claims) throw new Error('POST /sessions answered a token its own keys refuse')
  return { claims, authorization: `Bearer ${token}` }
}

const challengeFor = (drop: number, authorization?: string) =>
  app.inject({ method: 'POST', url: `/drops/${String(drop)}/room/challenge`, headers: authorization === undefined ? {} : { authorization } })

describe('asking for a challenge', () => {
  it("answers a session with a challenge at the API's difficulty, which a solution from the shared solver passes", async () => {
    const { claims, authorization } = await aSession()
    const response = await challengeFor(dropId, authorization)

    expect(response.statusCode).toBe(201)
    const issued = response.json<IssuedChallenge>()
    expect(issued.difficulty).toBe(4)
    expect(Date.parse(issued.expiresAt) - Date.now()).toBeGreaterThan(290_000)
    expect(app.get(ProofOfWork).refusal(issued.challenge, solve(issued.challenge, issued.difficulty).solution, claims, dropId)).toBeNull()
  })

  it('wants a session, and one that was not revoked', async () => {
    const { claims, authorization } = await aSession()
    expect((await challengeFor(dropId)).statusCode).toBe(401)
    expect((await challengeFor(dropId, 'Bearer forged')).statusCode).toBe(401)

    await db.pool.query('UPDATE sessions SET revoked_at = now() WHERE id = $1', [claims.sessionId])
    expect((await challengeFor(dropId, authorization)).statusCode).toBe(401)
  })

  it("answers 404 for a drop that doesn't exist, and 409 for one without a waiting room or past its end", async () => {
    const { authorization } = await aSession()
    const ending = await app.get(DropsRepository).create(aDrop({ room: true, admissionRate: 100, endsAt: new Date(Date.now() + 1500) }))
    expect((await challengeFor(dropId + 1000, authorization)).statusCode).toBe(404)
    expect((await challengeFor(roomless, authorization)).statusCode).toBe(409)
    expect((await challengeFor(ending, authorization)).statusCode).toBe(201)
    await new Promise((resolve) => setTimeout(resolve, 1600))
    expect((await challengeFor(ending, authorization)).statusCode).toBe(409)
  })
})
