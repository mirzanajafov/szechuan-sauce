import { Logger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import type { IssuedChallenge } from '@szechuan/contracts'
import { solve } from '@szechuan/pow'
import { beforeAll, describe, expect, it } from 'vitest'
import { AppModule } from '../src/app.module.ts'
import { createApp } from '../src/bootstrap.ts'
import { DropsRepository } from '../src/drops/drops.repository.ts'
import { ProofOfWork } from '../src/room/proof-of-work.ts'
import { aDrop, apiConfig } from './support/builders.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'
import { signed } from './support/requests.ts'

let db: TestDatabase
let app: NestFastifyApplication
let dropId: number
let roomless: number

const buyer = { sessionId: 'session-1', accountId: 'account-1' }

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

const challengeFor = (drop: number, authorization?: string) =>
  app.inject({ method: 'POST', url: `/drops/${String(drop)}/room/challenge`, headers: authorization === undefined ? {} : { authorization } })

describe('asking for a challenge', () => {
  it("answers a session with a challenge at the API's difficulty, which a solution from the shared solver passes", async () => {
    const response = await challengeFor(dropId, `Bearer ${signed(buyer)}`)

    expect(response.statusCode).toBe(201)
    const issued = response.json<IssuedChallenge>()
    expect(issued.difficulty).toBe(4)
    expect(Date.parse(issued.expiresAt) - Date.now()).toBeGreaterThan(290_000)
    expect(app.get(ProofOfWork).refusal(issued.challenge, solve(issued.challenge, issued.difficulty).solution, buyer, dropId)).toBeNull()
  })

  it('wants a session', async () => {
    expect((await challengeFor(dropId)).statusCode).toBe(401)
    expect((await challengeFor(dropId, 'Bearer forged')).statusCode).toBe(401)
  })

  it("answers 404 for a drop that doesn't exist, and 409 for one without a waiting room", async () => {
    expect((await challengeFor(dropId + 1000, `Bearer ${signed(buyer)}`)).statusCode).toBe(404)
    expect((await challengeFor(roomless, `Bearer ${signed(buyer)}`)).statusCode).toBe(409)
  })
})
