import { ESLint, Linter } from 'eslint'
import { beforeAll, describe, expect, it } from 'vitest'
import { sqlClocks } from '../sql-clocks.ts'

const linter = new Linter({ configType: 'flat' })
const checked: Linter.Config[] = [{ plugins: { repo: { rules: { 'sql-clocks': sqlClocks } } }, rules: { 'repo/sql-clocks': 'error' } }]
const twoReadings = 'line 1: 2 clock_timestamp() readings in one statement, which can differ, so read it once through c'

function problems(code: string): string[] {
  return linter.verify(code, checked).map(({ line, message }) => `line ${String(line)}: ${message}`)
}

describe('the SQL clock rule', () => {
  it.each([
    "query('SELECT now()')",
    "query('INSERT INTO holds (at) VALUES (NOW())')",
    'query(`SELECT now()`)',
    "query('SELECT current_timestamp')",
    "query('SELECT current_time')",
    "query('SELECT current_date')",
    "query('SELECT transaction_timestamp()')",
    "query('SELECT statement_timestamp()')",
    "query('SELECT localtimestamp')",
    "query('SELECT localtime')",
    "query('SELECT now ( )')",
  ])('finds a clock that reads the start of the transaction or the statement, spaced or not: %s', (code) => {
    expect(problems(code)).toHaveLength(1)
  })

  it.each([
    `query("SELECT 'now'::timestamptz")`,
    `query("SELECT timestamptz 'now'")`,
    `query("SELECT timestamptz'now'")`,
    `query("SELECT E'now'::timestamptz")`,
    `query("SELECT ' now '::timestamptz")`,
    `query("SELECT 'NOW'::timestamptz")`,
    `query("SELECT 'today'::date")`,
    `query("SELECT 'tomorrow'::date")`,
    `query("SELECT 'yesterday'::date")`,
    `query("SELECT 'tomorrow 10:00'::timestamptz")`,
    `query("SELECT '10:00 tomorrow'::timestamptz")`,
    `query("SELECT 'today allballs'::timestamptz")`,
    `query("SELECT 'tomorrow Europe/Amsterdam'::timestamptz")`,
  ])('finds a quoted time input fixed from the start of the transaction, alone or combined with a time or zone: %s', (code) => {
    expect(problems(code)).toHaveLength(1)
  })

  it('names the whole quoted literal that holds the time input, a doubled quote included', () => {
    expect(problems(`query("SELECT 'today'::date")`)).toEqual([
      "line 1: 'today' is fixed from the start of the transaction when the statement is read, so read clock_timestamp() once",
    ])
    expect(problems(`query("SELECT 'it''s now'::text")`)).toEqual([
      "line 1: 'it''s now' is fixed from the start of the transaction when the statement is read, so read clock_timestamp() once",
    ])
  })

  it('finds a schema-qualified clock, which reads past the stepped tests even alone in its statement', () => {
    expect(problems("query('SELECT pg_catalog.clock_timestamp()')")).toEqual([
      'line 1: pg_catalog.clock_timestamp() is schema-qualified, so the stepped tests cannot shadow it: call clock_timestamp() unqualified',
    ])
  })

  it.each(['now', 'timeofday', 'transaction_timestamp', 'statement_timestamp'])('finds a schema-qualified %s() once, as qualified', (clock) => {
    expect(problems(`query('SELECT pg_catalog.${clock}()')`)).toEqual([
      `line 1: pg_catalog.${clock}() is schema-qualified, so the stepped tests cannot shadow it: call clock_timestamp() unqualified`,
    ])
  })

  it.each(["query('SELECT pg_catalog. now()')", "query('SELECT pg_catalog .now()')", "query('SELECT d.id, pg_catalog. now() FROM drops d')"])(
    'reads a qualifier the same however its dot is spaced, after any earlier dot in the statement too: %s',
    (code) => {
      expect(problems(code)).toEqual([
        'line 1: pg_catalog.now() is schema-qualified, so the stepped tests cannot shadow it: call clock_timestamp() unqualified',
      ])
    },
  )

  it('never counts a spaced qualified call as a reading', () => {
    expect(problems("query('SELECT pg_catalog. clock_timestamp(), clock_timestamp()')")).toEqual([
      'line 1: pg_catalog.clock_timestamp() is schema-qualified, so the stepped tests cannot shadow it: call clock_timestamp() unqualified',
    ])
  })

  it('counts only unqualified clock_timestamp() calls as readings', () => {
    expect(problems("query('SELECT pg_catalog.clock_timestamp(), clock_timestamp()')")).toEqual([
      'line 1: pg_catalog.clock_timestamp() is schema-qualified, so the stepped tests cannot shadow it: call clock_timestamp() unqualified',
    ])
    expect(problems("query('SELECT my_clock_timestamp(), my_clock_timestamp()')")).toEqual([])
  })

  it('finds timeofday() even alone in its statement, since the stepped tests cannot shadow it', () => {
    expect(problems("query('SELECT timeofday()')")).toEqual(['line 1: timeofday() is a wall reading the stepped tests cannot shadow, so use clock_timestamp()'])
  })

  it.each([
    "query('UPDATE r SET at = clock_timestamp() WHERE due < clock_timestamp()')",
    'query(`SELECT clock_timestamp(), clock_timestamp()`)',
    'query(`UPDATE r SET at = clock_timestamp()\nWHERE id = ${id} AND due < clock_timestamp()`)',
    "query('SELECT clock_timestamp (), clock_timestamp ()')",
  ])('finds two clock_timestamp() readings in one statement, a string or a template with or without substitutions, spaced or not: %s', (code) => {
    expect(problems(code)).toEqual([twoReadings])
  })

  it.each([
    "query('WITH c AS (SELECT clock_timestamp() AS now) UPDATE r SET at = c.now FROM c')",
    'query(`SELECT clock_timestamp() AS now`)',
    "log('the stamp only moves forward, as Date.now() does')",
    "query('SELECT snow() FROM storms')",
    "query('SELECT my_now() FROM settings')",
    "query('SHOW current_timezone')",
    `query("SELECT 'nowhere' AS place")`,
    "query('SELECT transaction_timestamp FROM audit')",
    "query('SELECT statement_timestamp FROM audit')",
    "query('SELECT my_timeofday() FROM settings')",
    `query("SELECT 'snow', 'know'")`,
    `query("UPDATE r SET status = 'held', at = c.now WHERE kind = 'paid'")`,
  ])('passes one reading per statement and words that only look like a clock, outside any quoted literal included: %s', (code) => {
    expect(problems(code)).toEqual([])
  })

  it('names the line of the statement that reads the start clock', () => {
    expect(problems("const a = 1\nquery('SELECT now()')")).toEqual([
      'line 2: now() reads the start of the transaction or the statement, not the moment the statement decides, so read clock_timestamp() once',
    ])
  })

  it('misses a second reading inside a shared fragment substituted into a statement, which is beyond a rule that sees one literal at a time', () => {
    const code = "const late = 'clock_timestamp() > d.ends_at'\nquery(`WITH c AS (SELECT clock_timestamp() AS now) SELECT ${late} FROM drops d`)"

    expect(problems(code)).toEqual([])
  })
})

describe("the SQL clock rule's reach", () => {
  const eslint = new ESLint()
  const configFor = async (path: string): Promise<unknown> => {
    const config: unknown = await eslint.calculateConfigForFile(path)
    return config
  }
  const loadingTheConfigMs = 30_000

  beforeAll(async () => {
    await configFor('eslint.config.ts')
  }, loadingTheConfigMs)

  it.each(['apps/api/src/purchases/sample.ts', 'packages/invariants/src/sample.ts', 'tools/lab/src/sample.ts'])('checks the statements in %s', async (path) => {
    expect(await configFor(path)).toHaveProperty(['rules', 'repo/sql-clocks'], [2])
  })

  it('leaves the SQL in tests free', async () => {
    expect(await configFor('apps/api/test/sample.test.ts')).not.toHaveProperty(['rules', 'repo/sql-clocks'])
  })
})
