import { type Client, withClient } from '@szechuan/db'
import { now } from '@szechuan/loadgen'
import { databaseClock, type Injection, offSchedule } from './injection.ts'
import { allSucceeded } from './settle.ts'
import { median } from './statistics.ts'
import { jitterMs, latencyMs, latencyToxics, type Link } from './toxiproxy.ts'

const slowAfterStartMs = 200
const slowForMs = 10_000
const probePairs = 5
const leastAddedMs = 2 * (latencyMs - jitterMs)

export interface ProbePair {
  directMs: number
  proxiedMs: number
}

export interface LinkChange {
  scheduledAt: number
  answeredAt: number | null
  toxics: string[] | null
  probe: ProbePair[] | null
}

export interface Slowdown {
  idle: ProbePair[] | null
  slowed: LinkChange
  restored: LinkChange
}

async function timedMs(db: Client): Promise<number> {
  const sentAt = now()
  await db.query('SELECT 1')
  return now() - sentAt
}

async function probe(direct: Client, proxied: Client): Promise<ProbePair[]> {
  const pairs: ProbePair[] = []
  for (let pair = 0; pair < probePairs; pair += 1) pairs.push({ directMs: await timedMs(direct), proxiedMs: await timedMs(proxied) })
  return pairs
}

const linkChange = (scheduledAt: number): LinkChange => ({ scheduledAt, answeredAt: null, toxics: null, probe: null })

export function plannedSlowdown(startsAt: number): Slowdown {
  const slowedAt = startsAt + slowAfterStartMs
  return { idle: null, slowed: linkChange(slowedAt), restored: linkChange(slowedAt + slowForMs) }
}

async function slowOnTime({ clock, db }: Injection, link: Link, slowed: LinkChange): Promise<void> {
  await clock.until(slowed.scheduledAt)
  await link.slow()
  slowed.answeredAt = await databaseClock(db)
}

async function readAfter(link: Link, change: LinkChange, direct: Client, proxied: Client): Promise<void> {
  change.toxics = await link.toxics()
  change.probe = await probe(direct, proxied)
}

async function restoreOnTime({ clock, admin }: Injection, link: Link, restored: LinkChange): Promise<void> {
  await clock.until(restored.scheduledAt)
  await link.restore()
  await withClient(admin, async (direct) => {
    restored.answeredAt = await databaseClock(direct)
    await withClient(link.url, (proxied) => readAfter(link, restored, direct, proxied))
  })
}

export async function slowLink(injection: Injection, link: Link, slowdown: Slowdown): Promise<void> {
  await withClient(link.url, async (proxied) => {
    slowdown.idle = await probe(injection.db, proxied)
    const slowing = slowOnTime(injection, link, slowdown.slowed)
    const reading = slowing.then(
      () => readAfter(link, slowdown.slowed, injection.db, proxied),
      () => undefined,
    )
    const restoring = slowing.catch(() => undefined).then(() => restoreOnTime(injection, link, slowdown.restored))
    await allSucceeded([slowing, reading, restoring])
  })
}

function slowedByMs(pairs: readonly ProbePair[]): number {
  return median(pairs.map(({ directMs, proxiedMs }) => proxiedMs - directMs))
}

export function slowdownProblems({ slowed, restored }: Slowdown): string[] {
  const link = 'the link to Postgres'
  const listed = (toxics: readonly string[]) => (toxics.length === 0 ? 'no toxic' : toxics.join(' and '))
  const bothLatencies = (toxics: readonly string[]) => toxics.length === latencyToxics.length && latencyToxics.every((toxic) => toxics.includes(toxic))
  const slowedBy = slowed.probe && slowedByMs(slowed.probe)
  return [
    ...offSchedule('slowdown', link, slowed.scheduledAt, slowed.answeredAt),
    ...offSchedule('restore', link, restored.scheduledAt, restored.answeredAt),
    ...(slowed.toxics && !bothLatencies(slowed.toxics) ? [`Toxiproxy listed ${listed(slowed.toxics)} after the slowdown, not ${listed(latencyToxics)}`] : []),
    ...(restored.toxics && restored.toxics.length > 0 ? [`Toxiproxy still listed ${listed(restored.toxics)} after the restore`] : []),
    ...(slowedBy !== null && slowedBy < leastAddedMs / 2
      ? [
          `after the slowdown the probe through Toxiproxy was ${slowedBy.toFixed(1)} ms slower than the direct one at the median, under half the ${String(leastAddedMs)} ms its toxics add at least`,
        ]
      : []),
  ]
}
