import { describe, expect, it } from 'vitest'
import { cutTarget, excusedByOutage, firstWriteAfter, outageTasksOf } from '../src/redis-restarts.ts'
import { aRedisOutage, aTickFailure } from './builders.ts'

describe("cutting the AOF's tail", () => {
  const recorded = (size: number, modifiedAt: number) => ({ at: modifiedAt + 40, size, modifiedAt })

  it('cuts back to the newest size recorded at or before a second before the kill, and to nothing when no size is that old', () => {
    const records = [recorded(100, 500), recorded(300, 1000), recorded(300, 1000), recorded(900, 1800)]

    expect(cutTarget(records, 2000)).toEqual(recorded(300, 1000))
    expect(cutTarget(records, 1999)).toEqual(recorded(100, 500))
    expect(cutTarget(records, 1400)).toBeUndefined()
  })

  it('finds the first write the cut lost, as the earliest time of a last write recorded after the one it cut back to, and none when nothing was written since', () => {
    const records = [recorded(100, 500), recorded(300, 1000), recorded(300, 1000), recorded(600, 1500), recorded(900, 1800)]

    expect(firstWriteAfter(records, 1000)).toBe(1500)
    expect(firstWriteAfter(records, 1800)).toBeNull()
  })
})

describe("a worker's failures during Redis's outage", () => {
  const at = (iso: string) => Date.parse(`2026-11-11T06:39:${iso}Z`)
  const outage = aRedisOutage({ stopSentAt: at('31.440'), stoppedAt: at('31.462'), answeredAt: at('32.173') })
  const reconciler = 'reconciling the slots of redis drops'
  const dropJob = 'moving drops along'
  const maxRetries = 'Reached the max retries per request limit (which is 1). Refer to "maxRetriesPerRequest" option for details.'
  const failed = (task: string, failure: string, failedAt: string, recoveredAt: string | null = '2026-11-11T06:39:35.392Z') => ({
    ...aTickFailure(failure),
    task,
    at: `2026-11-11T06:39:${failedAt}Z`,
    recoveredAt,
  })

  it("excuses the reconciler and the drop job failing on Redis's client from the stop's send until two command timeouts after Redis answered, once they recovered by the task's next tick after that", () => {
    const excused = [
      failed(reconciler, 'could not reconcile drop 1 (Command timed out)', '34.389502891'),
      failed(dropJob, `could not flag the end of drop 1 in Redis (${maxRetries})`, '33.000'),
      failed(reconciler, 'could not reconcile drop 1 (Connection is closed.)', '31.450'),
      failed(reconciler, 'could not reconcile drop 1 (Command timed out)', '36.100', '2026-11-11T06:39:37.150Z'),
      failed(dropJob, `could not flag the end of drop 1 in Redis (${maxRetries})`, '36.100', '2026-11-11T06:39:36.350Z'),
    ]

    expect(excusedByOutage(outage, excused, outageTasksOf({ approach: 'redis' }))).toEqual(excused)
  })

  it('excuses no Postgres failure of either task, no failure that recovered late or never, none from before the send or after the window, none of a task that only talks to Postgres, and none in a run without a Redis outage', () => {
    const failures = [
      failed(reconciler, 'could not reconcile drop 1 (Connection terminated unexpectedly)', '33.000'),
      failed(dropJob, 'could not move drop 1 from open to ended (Connection terminated unexpectedly)', '33.000'),
      failed(reconciler, 'could not reconcile drop 1 (Command timed out)', '34.389', null),
      failed(reconciler, 'could not reconcile drop 1 (Command timed out)', '34.389', '2026-11-11T06:39:37.200Z'),
      failed(dropJob, `could not flag the end of drop 1 in Redis (${maxRetries})`, '36.100', '2026-11-11T06:39:36.400Z'),
      failed(reconciler, 'could not reconcile drop 1 (Command timed out)', '31.430'),
      failed(reconciler, 'could not reconcile drop 1 (Command timed out)', '36.300'),
      failed('deciding queued purchases', 'Command timed out', '33.000'),
    ]

    expect(excusedByOutage(outage, failures, outageTasksOf({ approach: 'redis' }))).toEqual([])
    expect(
      excusedByOutage(null, [failed(reconciler, 'could not reconcile drop 1 (Command timed out)', '34.389')], outageTasksOf({ approach: 'redis' })),
    ).toEqual([])
  })

  it("excuses only the room's admissions on a room drop of update or queue, never the slot tasks of a redis run, and both on a redis room drop", () => {
    const room = 'admitting buyers from the room'
    const failures = [
      failed(room, 'could not admit from the room of drop 1 (Command timed out)', '33.000', '2026-11-11T06:39:33.300Z'),
      failed(reconciler, 'could not reconcile drop 1 (Command timed out)', '34.389502891'),
      failed(dropJob, `could not flag the end of drop 1 in Redis (${maxRetries})`, '33.000'),
    ]

    expect(excusedByOutage(outage, failures, outageTasksOf({ approach: 'update', admissionRate: 800 })).map(({ task }) => task)).toEqual([room])
    expect(excusedByOutage(outage, failures, outageTasksOf({ approach: 'queue', admissionRate: 800 })).map(({ task }) => task)).toEqual([room])
    expect(excusedByOutage(outage, failures, outageTasksOf({ approach: 'redis', admissionRate: 800 })).map(({ task }) => task)).toEqual([
      room,
      reconciler,
      dropJob,
    ])
    expect(excusedByOutage(outage, failures, outageTasksOf({ approach: 'update' }))).toEqual([])
  })
})
