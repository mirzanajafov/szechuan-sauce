import { describe, it, onTestFinished } from 'vitest'
import { aClient, createTestDatabase } from './support/database.ts'
import { until } from './support/until.ts'

describe("a test database's pool", () => {
  it('lets the server end an idle connection, the way a forced drop does, without an unhandled error', async () => {
    const db = await createTestDatabase()
    onTestFinished(() => db.drop())
    const {
      rows: [idle],
    } = await db.pool.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
    if (!idle) throw new Error('reading the backend pid returned no row')

    await (await aClient(db)).query('SELECT pg_terminate_backend($1)', [idle.pid])

    await until('the pool to let go of the ended connection', () => db.pool.totalCount === 0)
  })
})
