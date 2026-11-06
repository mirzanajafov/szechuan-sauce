import pg from 'pg'
import { describe, expect, it } from 'vitest'
import { createTestDatabase } from './support/database.ts'

describe("a test database's teardown", () => {
  it('fails when a test left a connection open on the database, after dropping it anyway', async () => {
    const db = await createTestDatabase()
    const leaked = new pg.Client(db.url)
    const ended = new Promise<unknown>((resolve) => leaked.on('error', resolve))
    await leaked.connect()

    await expect(db.drop()).rejects.toThrow('a test left a connection open on its database')

    expect(await ended).toMatchObject({ code: '57P01' })
  })
})
