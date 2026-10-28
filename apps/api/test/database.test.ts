import pg from 'pg'
import { describe, expect, it } from 'vitest'
import { isDatabaseBusy } from '../src/database/database.ts'

const databaseError = (code: string) => Object.assign(new pg.DatabaseError('refused', 0, 'error'), { code })

describe('telling a busy database from a broken one', () => {
  it.each([
    ['a statement cancelled by its timeout', databaseError('57014')],
    ['no connection slot left on the server', databaseError('53300')],
    ['no pooled connection free in time', new Error('timeout exceeded when trying to connect')],
    ['a new connection that did not open in time', new Error('Connection terminated due to connection timeout')],
  ])('counts %s as busy', (_, error) => {
    expect(isDatabaseBusy(error)).toBe(true)
  })

  it('leaves real failures to fail', () => {
    expect(isDatabaseBusy(databaseError('23505'))).toBe(false)
    expect(isDatabaseBusy(new Error('connection refused'))).toBe(false)
  })
})
