import { describe, expect, it } from 'vitest'
import { loopDelayLine } from '../../../apps/api/src/event-loop-delay-line.ts'
import { sweptLine } from '../../../apps/api/src/reservations/sweep-tally.ts'
import {
  checkpointLine,
  logsSay,
  parseLoopDelays,
  parseSettledDrops,
  parseSweeps,
  parseTickFailures,
  refusedBy,
  refusedConstraints,
  refusedWrite,
  tickFailureLines,
} from '../src/container-logs.ts'

const worker = 'szechuan-lab-worker-1'
const workerStdout = [
  '2026-11-07T19:21:00.500000000Z [Nest] 1  - 11/07/2026, 7:21:00 PM     LOG [NestApplication] Nest application successfully started',
  '2026-11-07T19:21:03.950000000Z [Nest] 1  - 11/07/2026, 7:21:03 PM     LOG [ExpirySweeper] sweeping expired holds works again',
]
const workerStderr = [
  '2026-11-07T19:21:03.900000000Z [Nest] 1  - 11/07/2026, 7:21:03 PM   ERROR [ExpirySweeper] sweeping expired holds failed, and the same failure is retried quietly: canceling statement due to statement timeout',
  '2026-11-07T19:21:04.123456789Z [Nest] 1  - 11/07/2026, 7:21:04 PM   ERROR [DropJob] moving drops along failed, and the same failure is retried quietly: Connection terminated unexpectedly',
]
const workerLog = [...workerStdout, ...workerStderr]
const postgresLog = [
  '2026-11-07T17:53:53.621095834Z 2026-11-07 17:53:53.620 UTC [54] ERROR:  new row for relation "refusal_probe" violates check constraint "refusal_probe_positive"',
  '2026-11-07T17:53:53.621157281Z 2026-11-07 17:53:53.620 UTC [54] DETAIL:  Failing row contains (-1).',
  '2026-11-07T17:53:53.621170387Z 2026-11-07 17:53:53.620 UTC [54] STATEMENT:  CREATE TEMP TABLE refusal_probe (n int CONSTRAINT refusal_probe_positive CHECK (n > 0)); INSERT INTO refusal_probe VALUES (-1)',
  '2026-11-07T17:53:54.100421390Z 2026-11-07 17:53:54.100 UTC [61] ERROR:  duplicate key value violates unique constraint "reservations_one_per_account"',
  '2026-11-07T17:53:54.100436720Z 2026-11-07 17:53:54.100 UTC [61] DETAIL:  Key (drop_id, account_id)=(7, account-a) already exists.',
]
const refusals = postgresLog.flatMap((line) => refusedWrite(line) ?? [])

describe("a worker's log", () => {
  it('pairs a failed tick with the time its task worked again however the two streams arrive interleaved, here with the recovery on stdout first, by ordering them on their timestamps', () => {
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
    expect(parseTickFailures(worker, workerStdout.slice(0, 1))).toEqual([])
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

describe("a worker's line for a drop whose slots settled", () => {
  it('gives the drop, how its keeper came to keep it, the wall time of its passes, loads and compares, its orphans by how they settled, and its conflicts', () => {
    const line =
      '2026-11-11T17:20:01.000000001Z [Nest] 1  - 11/11/2026, 5:20:01 PM     LOG [SlotReconciler] the slots of drop 7 settled, kept since its load. Wall time: passes 31 in 120.5 ms, longest 9.1 ms, 1 failed. Loads 1 in 40.2 ms, longest 40.2 ms, 1 failed. Compares 2 in 61.0 ms, longest 33.4 ms, 0 failed. Orphans 3 given back, 1 found held. Conflicts 5.'
    expect(parseSettledDrops(worker, [...workerLog, line])).toEqual([
      {
        worker,
        dropId: 7,
        since: 'its load',
        passes: { count: 31, totalMs: 120.5, longestMs: 9.1, failed: 1 },
        loads: { count: 1, totalMs: 40.2, longestMs: 40.2, failed: 1 },
        compares: { count: 2, totalMs: 61, longestMs: 33.4, failed: 0 },
        orphans: { givenBack: 3, foundHeld: 1 },
        conflicts: 5,
      },
    ])
    expect(parseSettledDrops(worker, workerLog)).toEqual([])
  })
})

describe("Postgres's log, as captured from a CHECK refusing a write", () => {
  it('gives each write a CHECK refused, with its relation and constraint and not the row, and skips the lines that follow and any other error', () => {
    expect(refusals).toEqual([{ at: '2026-11-07T17:53:53.621095834Z', relation: 'refusal_probe', constraint: 'refusal_probe_positive' }])
  })

  it('names the constraints that refused writes, once each, and nothing when none did', () => {
    const [refused] = refusals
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

describe("the sweeper's lines", () => {
  it("reads each second's window as the sweeper wrote it, with its span, what it released and every tick's time, and nothing else", () => {
    const first = { spanMs: 1004, released: 0, tickMs: [0.5, 0.25] }
    const second = { spanMs: 1012, released: 12, tickMs: [3.4] }
    const lines = [
      `2026-11-17T12:00:02.000000001Z [Nest] 1  - 11/17/2026, 12:00:02 PM     LOG [ExpirySweeper] ${sweptLine(second)}`,
      `2026-11-17T12:00:01.000000001Z [Nest] 1  - 11/17/2026, 12:00:01 PM     LOG [ExpirySweeper] ${sweptLine(first)}`,
      `2026-11-17T12:00:03.000000001Z [Nest] 1  - 11/17/2026, 12:00:03 PM     LOG [QueueConsumer] ${sweptLine(second)}`,
    ]

    expect(parseSweeps(lines)).toEqual([
      { at: '2026-11-17T12:00:01.000000001Z', ...first },
      { at: '2026-11-17T12:00:02.000000001Z', ...second },
    ])
  })
})

describe('the lines a traced run keeps', () => {
  it("keeps Postgres's checkpoint lines with their times, a forced one and a timed one alike, and nothing else", () => {
    const lines = [
      '2026-12-05T17:00:01.000000000Z 2026-12-05 17:00:01.000 UTC [27] LOG:  checkpoint starting: immediate force wait',
      '2026-12-05T17:00:01.200000000Z 2026-12-05 17:00:01.200 UTC [27] LOG:  checkpoint complete: wrote 3 buffers (0.0%); 0 WAL file(s) added',
      '2026-12-05T17:05:01.000000000Z 2026-12-05 17:05:01.000 UTC [27] LOG:  checkpoint starting: time',
      '2026-12-05T17:05:02.000000000Z 2026-12-05 17:05:02.000 UTC [54] ERROR:  canceling statement due to statement timeout',
    ]

    expect(lines.flatMap((line) => checkpointLine(line)?.at ?? [])).toEqual([
      '2026-12-05T17:00:01.000000000Z',
      '2026-12-05T17:00:01.200000000Z',
      '2026-12-05T17:05:01.000000000Z',
    ])
  })

  it("reads each interval's event loop delay from the line the API logs, in ms past its timer", () => {
    const histogram = { percentile: (percent: number) => (percent === 50 ? 10.2e6 : 41.5e6), max: 58e6 }
    const lines = [
      `2026-12-05T17:00:02.000000000Z [Nest] 1  - 12/05/2026, 5:00:02 PM     LOG [EventLoopDelayLog] ${loopDelayLine(histogram)}`,
      '2026-12-05T17:00:02.100000000Z [Nest] 1  - 12/05/2026, 5:00:02 PM     LOG [NestApplication] Nest application successfully started',
    ]

    expect(parseLoopDelays(lines)).toEqual([{ at: '2026-12-05T17:00:02.000000000Z', p50Ms: 0.2, p99Ms: 31.5, maxMs: 48 }])
  })
})

describe("what a run's logs say when it fails", () => {
  const postgres = { refusedWrites: refusals, checkpoints: [], linesRead: postgresLog.length }
  const failing = { tickFailures: parseTickFailures(worker, workerLog), settledDrops: [], sweeps: [], linesRead: workerLog.length }
  const quiet = { tickFailures: [], settledDrops: [], sweeps: [], linesRead: 1 }

  it('gives the refused writes and the failed ticks', () => {
    expect(logsSay({ workers: { [worker]: failing, 'szechuan-lab-worker-2': quiet }, postgres })).toBe(
      "its containers' logs say: a write was refused by refusal_probe_positive; szechuan-lab-worker-1 failed sweeping expired holds: canceling statement due to statement timeout; szechuan-lab-worker-1 failed moving drops along: Connection terminated unexpectedly",
    )
  })

  it('keeps what every other log shows when one could not be read', () => {
    const missing = 'could not be read: Error: docker logs --timestamps szechuan-lab-worker-2 failed with 1: Error response from daemon: No such container'

    expect(logsSay({ workers: { [worker]: failing, 'szechuan-lab-worker-2': missing }, postgres })).toBe(
      `its containers' logs say: a write was refused by refusal_probe_positive; szechuan-lab-worker-1 failed sweeping expired holds: canceling statement due to statement timeout; szechuan-lab-worker-1 failed moving drops along: Connection terminated unexpectedly; szechuan-lab-worker-2's log ${missing}`,
    )
    expect(logsSay({ workers: { [worker]: quiet }, postgres: 'could not be read: Error: Postgres logged nothing' })).toBe(
      "its containers' logs say: Postgres's log could not be read: Error: Postgres logged nothing",
    )
  })

  it('names a worker that logged nothing, rather than saying it had no failed tick', () => {
    expect(logsSay({ workers: { [worker]: quiet, 'szechuan-lab-worker-2': { tickFailures: [], settledDrops: [], sweeps: [], linesRead: 0 } }, postgres })).toBe(
      "its containers' logs say: a write was refused by refusal_probe_positive; szechuan-lab-worker-2 logged nothing",
    )
  })

  it('says Postgres logged nothing for an empty slice, rather than that no write was refused', () => {
    expect(logsSay({ workers: { [worker]: quiet }, postgres: { refusedWrites: [], checkpoints: [], linesRead: 0 } })).toBe(
      "its containers' logs say: Postgres logged nothing",
    )
  })

  it('says so when they show nothing', () => {
    expect(logsSay({ workers: { [worker]: quiet }, postgres: { refusedWrites: [], checkpoints: [], linesRead: 2 } })).toBe(
      "its containers' logs show no failed tick and no refused write",
    )
  })
})
