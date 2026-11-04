import { describe, expect, it } from 'vitest'
import { dropLeftoversOnThisMachine, testDatabaseName } from './support/test-databases.ts'

describe('test database names', () => {
  it('carry the second they were made in, so a later run can tell a leftover from a live one', () => {
    expect(testDatabaseName('szechuan_shadow', new Date('2026-11-03T12:00:00.900Z'))).toMatch(/^szechuan_shadow_1793707200_[0-9a-f]{32}$/)
  })
})

describe('dropping leftover test databases', () => {
  it('leaves every database alone on a server that is not this machine, without connecting to it', async () => {
    expect(await dropLeftoversOnThisMachine('postgresql://szechuan:szechuan@db.invalid:5451/postgres', new Date())).toEqual({
      kind: 'skipped',
      host: 'db.invalid',
    })
  })
})
