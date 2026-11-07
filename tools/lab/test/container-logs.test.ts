import { describe, expect, it } from 'vitest'
import { logsSay, parseRefusedWrites, parseTickFailures, refusedBy, refusedConstraints, tickFailureLines } from '../src/container-logs.ts'

const worker = 'szechuan-lab-worker-1'
const workerStdout = [
  '2026-11-07T19:21:00.5Z [Nest] 1  - 11/07/2026, 7:21:00 PM     LOG [NestApplication] Nest application successfully started',
  '2026-11-07T19:21:03.95Z [Nest] 1  - 11/07/2026, 7:21:03 PM     LOG [ExpirySweeper] sweeping expired holds works again',
]
const workerStderr = [
  '2026-11-07T19:21:03.9Z [Nest] 1  - 11/07/2026, 7:21:03 PM   ERROR [ExpirySweeper] sweeping expired holds failed, and the same failure is retried quietly: canceling statement due to statement timeout',
  '2026-11-07T19:21:04.123456789Z [Nest] 1  - 11/07/2026, 7:21:04 PM   ERROR [DropJob] moving drops along failed, and the same failure is retried quietly: Connection terminated unexpectedly',
]
const workerLog = [...workerStdout, ...workerStderr].join('\n')
const postgresLog = [
  '2026-11-07T17:53:53.621095834Z 2026-11-07 17:53:53.620 UTC [54] ERROR:  new row for relation "refusal_probe" violates check constraint "refusal_probe_positive"',
  '2026-11-07T17:53:53.621157281Z 2026-11-07 17:53:53.620 UTC [54] DETAIL:  Failing row contains (-1).',
  '2026-11-07T17:53:53.621170387Z 2026-11-07 17:53:53.620 UTC [54] STATEMENT:  CREATE TEMP TABLE refusal_probe (n int CONSTRAINT refusal_probe_positive CHECK (n > 0)); INSERT INTO refusal_probe VALUES (-1)',
  '2026-11-07T17:53:54.1Z 2026-11-07 17:53:54.100 UTC [61] ERROR:  duplicate key value violates unique constraint "reservations_one_per_account"',
  '2026-11-07T17:53:54.1Z 2026-11-07 17:53:54.100 UTC [61] DETAIL:  Key (drop_id, account_id)=(7, account-a) already exists.',
].join('\n')

describe("a worker's log", () => {
  it('pairs a failed tick with the time its task worked again although stdout, read first, holds the recovery, by ordering the two streams on timestamps padded where Docker trimmed them', () => {
    expect(parseTickFailures(worker, workerLog)).toEqual([
      {
        worker,
        at: '2026-11-07T19:21:03.900000000Z',
        task: 'sweeping expired holds',
        failure: 'canceling statement due to statement timeout',
        recoveredAt: '2026-11-07T19:21:03.950000000Z',
      },
      { worker, at: '2026-11-07T19:21:04.123456789Z', task: 'moving drops along', failure: 'Connection terminated unexpectedly', recoveredAt: null },
    ])
  })

  it('gives nothing for a log with no failed tick', () => {
    expect(
      parseTickFailures(worker, '2026-11-07T19:21:00.5Z [Nest] 1  - 11/07/2026, 7:21:00 PM     LOG [NestApplication] Nest application successfully started\n'),
    ).toEqual([])
  })

  it('names each worker, task and failure once, with how many times it failed', () => {
    const [timeout, dropped] = parseTickFailures(worker, workerLog)
    if (!timeout || !dropped) throw new Error('the fixture lost a failure')

    expect(tickFailureLines([timeout, dropped, timeout])).toEqual([
      'szechuan-lab-worker-1 failed sweeping expired holds: canceling statement due to statement timeout (2 times)',
      'szechuan-lab-worker-1 failed moving drops along: Connection terminated unexpectedly',
    ])
  })
})

describe("Postgres's log, as captured from a CHECK refusing a write", () => {
  it('gives each write a CHECK refused, with its relation and constraint and not the row, and skips the lines that follow and any other error', () => {
    expect(parseRefusedWrites(postgresLog)).toEqual([{ at: '2026-11-07T17:53:53.621095834Z', relation: 'refusal_probe', constraint: 'refusal_probe_positive' }])
  })

  it('names the constraints that refused writes, once each, and nothing when none did', () => {
    const [refused] = parseRefusedWrites(postgresLog)
    if (!refused) throw new Error('the fixture lost its refusal')

    expect(refusedConstraints([refused, refused, { ...refused, constraint: 'reservations_cancelled_before_expiry' }])).toEqual([
      'refusal_probe_positive',
      'reservations_cancelled_before_expiry',
    ])
    expect(refusedBy(['refusal_probe_positive', 'reservations_cancelled_before_expiry'])).toBe(
      'a write was refused by refusal_probe_positive, reservations_cancelled_before_expiry',
    )
    expect(refusedBy([])).toBeUndefined()
  })
})

describe("what a run's logs say when it fails", () => {
  const postgres = { refusedWrites: parseRefusedWrites(postgresLog), linesRead: { 'szechuan-lab-postgres': 5 } }
  const workers = { tickFailures: parseTickFailures(worker, workerLog), linesRead: { [worker]: 4 } }

  it('gives the refused writes and the failed ticks', () => {
    expect(logsSay({ workers, postgres })).toBe(
      "its containers' logs say: a write was refused by refusal_probe_positive; szechuan-lab-worker-1 failed sweeping expired holds: canceling statement due to statement timeout; szechuan-lab-worker-1 failed moving drops along: Connection terminated unexpectedly",
    )
  })

  it('keeps what one log shows when the other could not be read', () => {
    expect(logsSay({ workers: 'could not be read: Error: No such container: szechuan-lab-worker-2', postgres })).toBe(
      "its containers' logs say: a write was refused by refusal_probe_positive; the workers' logs could not be read: Error: No such container: szechuan-lab-worker-2",
    )
    expect(logsSay({ workers, postgres: 'could not be read: Error: Postgres logged nothing' })).toContain(
      "its containers' logs say: Postgres's log could not be read: Error: Postgres logged nothing; szechuan-lab-worker-1 failed",
    )
  })

  it('says so when they show nothing', () => {
    expect(
      logsSay({ workers: { tickFailures: [], linesRead: { [worker]: 1 } }, postgres: { refusedWrites: [], linesRead: { 'szechuan-lab-postgres': 2 } } }),
    ).toBe("its containers' logs show no failed tick and no refused write")
  })
})
