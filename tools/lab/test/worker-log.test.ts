import { describe, expect, it } from 'vitest'
import { breaksAConstraint, tickFailures } from '../src/worker-log.ts'

const worker = 'szechuan-lab-worker-1'
const refused = 'new row for relation "reservations" violates check constraint "reservations_expired_at_or_after_expiry"'
const log = [
  '2026-11-07T19:21:00.5Z [Nest] 1  - 11/07/2026, 7:21:00 PM     LOG [NestApplication] Nest application successfully started',
  `2026-11-07T19:21:03.123456789Z [Nest] 1  - 11/07/2026, 7:21:03 PM   ERROR [ExpirySweeper] sweeping expired holds failed, and the same failure is retried quietly: ${refused}`,
  '2026-11-07T19:21:04.2Z [Nest] 1  - 11/07/2026, 7:21:04 PM   ERROR [DropJob] moving drops along failed, and the same failure is retried quietly: Connection terminated unexpectedly',
  '2026-11-07T19:21:03.9Z [Nest] 1  - 11/07/2026, 7:21:03 PM     LOG [ExpirySweeper] sweeping expired holds works again',
].join('\n')

describe("a worker's log", () => {
  it('gives each failed tick with its worker, time, task and failure, and the time its task worked again, ordering the two streams by their timestamps', () => {
    expect(tickFailures(worker, log)).toEqual([
      { worker, at: '2026-11-07T19:21:03.123456789Z', task: 'sweeping expired holds', failure: refused, recoveredAt: '2026-11-07T19:21:03.900000000Z' },
      { worker, at: '2026-11-07T19:21:04.200000000Z', task: 'moving drops along', failure: 'Connection terminated unexpectedly', recoveredAt: null },
    ])
  })

  it('tells a write the schema refused from any other failure', () => {
    const [sweeper, dropJob] = tickFailures(worker, log)

    expect([sweeper, dropJob].map((failure) => failure !== undefined && breaksAConstraint(failure))).toEqual([true, false])
  })

  it('gives nothing for a log with no failed tick', () => {
    expect(
      tickFailures(worker, '2026-11-07T19:21:00.5Z [Nest] 1  - 11/07/2026, 7:21:00 PM     LOG [NestApplication] Nest application successfully started\n'),
    ).toEqual([])
  })
})
