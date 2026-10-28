import { beforeAll, describe, expect, it } from 'vitest'
import { Database } from '../src/database/database.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'

let db: TestDatabase

beforeAll(async () => {
  db = await createTestDatabase()
  return () => db.drop()
})

describe('the connection pool', () => {
  it('bounds every transaction by the statement timeout too, so a multi-statement purchase cannot outlast it', async () => {
    const database = new Database({ url: db.url, poolSize: 1, statementTimeoutMs: 2000 })

    const { rows } = await database.pool.query<{ transaction_timeout: string; statement_timeout: string }>(
      'SELECT current_setting($1) AS transaction_timeout, current_setting($2) AS statement_timeout',
      ['transaction_timeout', 'statement_timeout'],
    )
    await database.onApplicationShutdown()

    expect(rows).toEqual([{ transaction_timeout: '2s', statement_timeout: '2s' }])
  })
})
