import { describe, expect, it } from 'vitest'
import { findClockReads } from '../sql-clocks.ts'

describe('the SQL clock check', () => {
  it.each([
    "query('SELECT now()')",
    "query('INSERT INTO holds (at) VALUES (NOW())')",
    "query('SELECT current_timestamp')",
    "query('SELECT current_time')",
    "query('SELECT transaction_timestamp()')",
    "query('SELECT statement_timestamp()')",
    "query('SELECT localtimestamp')",
    "query('SELECT localtime')",
  ])('finds a clock that reads the start of the transaction or the statement: %s', (source) => {
    expect(findClockReads('statement.ts', source)).toHaveLength(1)
  })

  it('finds two clock_timestamp() readings in one statement, in a string or in a template around a substitution', () => {
    expect(findClockReads('statement.ts', "query('UPDATE r SET at = clock_timestamp() WHERE due < clock_timestamp()')")).toEqual([
      'line 1: 2 clock_timestamp() readings in one statement, which can differ, so read it once through c',
    ])
    expect(findClockReads('statement.ts', 'query(`UPDATE r SET at = clock_timestamp()\nWHERE id = ${id} AND due < clock_timestamp()`)')).toEqual([
      'line 1: 2 clock_timestamp() readings in one statement, which can differ, so read it once through c',
    ])
  })

  it('passes one clock_timestamp() reading in each statement, and Date.now() outside the SQL', () => {
    const source = [
      "query('WITH c AS (SELECT clock_timestamp() AS now) UPDATE r SET at = c.now FROM c')",
      "query('SELECT clock_timestamp() AS now')",
      'const checkedAt = Date.now()',
    ].join('\n')

    expect(findClockReads('statement.ts', source)).toEqual([])
  })

  it('names the line of the statement that reads the start clock', () => {
    expect(findClockReads('statement.ts', "const a = 1\nquery('SELECT now()')")).toEqual([
      'line 2: now() reads the start of the transaction or the statement, not the moment the statement decides, so read clock_timestamp() once',
    ])
  })

  it('misses a second reading inside a shared fragment substituted into a statement, which is beyond a check that sees one literal at a time', () => {
    const source = "const late = 'clock_timestamp() > d.ends_at'\nquery(`WITH c AS (SELECT clock_timestamp() AS now) SELECT ${late} FROM drops d`)"

    expect(findClockReads('statement.ts', source)).toEqual([])
  })
})
