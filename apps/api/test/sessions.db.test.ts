import { Logger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { beforeAll, describe, expect, it } from 'vitest'
import { AppModule } from '../src/app.module.ts'
import { createApp } from '../src/bootstrap.ts'
import { SessionTokens } from '../src/sessions/session-tokens.ts'
import { SignedTokens } from '../src/tokens/signed-tokens.ts'
import { apiConfig, sessionKeys } from './support/builders.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'

let db: TestDatabase
let app: NestFastifyApplication

beforeAll(async () => {
  Logger.overrideLogger(false)
  db = await createTestDatabase()
  return () => db.drop()
})

beforeAll(async () => {
  app = await createApp(AppModule.register(apiConfig(db.url)))
  await app.init()
  return () => app.close()
})

describe('creating a session', () => {
  it('creates an anonymous account with a session, and answers with a token that names both', async () => {
    const response = await app.inject({ method: 'POST', url: '/sessions' })

    expect(response.statusCode).toBe(201)
    const body = response.json<{ accountId: string; token: string }>()
    const claims = new SessionTokens(new SignedTokens(sessionKeys)).verify(body.token)
    expect(claims?.accountId).toBe(body.accountId)
    const { rows } = await db.pool.query('SELECT account_id, revoked_at FROM sessions WHERE id = $1', [claims?.sessionId])
    expect(rows).toEqual([{ account_id: body.accountId, revoked_at: null }])
  })

  it('gives every visitor an account of their own', async () => {
    const [first, second] = await Promise.all([app.inject({ method: 'POST', url: '/sessions' }), app.inject({ method: 'POST', url: '/sessions' })])

    expect(first.json<{ accountId: string }>().accountId).not.toBe(second.json<{ accountId: string }>().accountId)
  })
})
