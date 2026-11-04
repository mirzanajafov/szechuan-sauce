import { describe, expect, it } from 'vitest'
import { pointsAtLocalhost, testDatabaseName } from '../src/databases.ts'

describe('test database names', () => {
  it('carry the second they were made in, so a later run can tell a leftover from a live one', () => {
    expect(testDatabaseName('szechuan_shadow', new Date('2026-11-03T12:00:00.900Z'))).toMatch(/^szechuan_shadow_1793707200_[0-9a-f]{32}$/)
  })
})

describe('where the global setup drops leftover test databases', () => {
  it('is only a server at localhost or 127.0.0.1, so not one named db.invalid or the Postgres container of a CI run', () => {
    const hosts = ['localhost', '127.0.0.1', 'db.invalid', 'szechuan-ci-1793779942-879654-postgres']
    expect(hosts.map((host) => pointsAtLocalhost(`postgresql://szechuan:szechuan@${host}:5451/postgres`))).toEqual([true, true, false, false])
  })
})
