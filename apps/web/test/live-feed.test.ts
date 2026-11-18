import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { DemoView } from '../src/demo-view.ts'
import { type FeedCaps, type FeedTimings, LiveFeed } from '../src/server/live-feed.ts'
import { aDrop, aDropView } from './builders.ts'
import { until } from './fake-api.ts'

const timings: FeedTimings = { pollMs: 20, freshMs: 1000, staleMs: 60_000, heartbeatMs: 60_000 }
const caps: FeedCaps = { streams: 10, streamsPerAddress: 4, queuedMessages: 16 }
const decoder = new TextDecoder()

function aFeed(views: { now: DemoView }, settings: { timings?: FeedTimings; caps?: FeedCaps } = {}) {
  const read = vi.fn(() => Promise.resolve(views.now))
  return { feed: new LiveFeed(read, settings.timings ?? timings, settings.caps ?? caps), read }
}

function listen(feed: LiveFeed, address: string) {
  const leaving = new AbortController()
  onTestFinished(() => {
    leaving.abort()
  })
  const stream = feed.open(address, leaving.signal)
  if (!stream) throw new Error(`the feed refused a stream for ${address}`)
  const reader = stream.getReader()
  return {
    leave: () => {
      leaving.abort()
    },
    next: async () => {
      const { value, done } = await reader.read()
      return done ? 'closed' : decoder.decode(value)
    },
  }
}

const event = (view: DemoView) => `data: ${JSON.stringify(view)}\n\n`

describe('the live feed', () => {
  it('reads the API once for any number of streams, and sends each of them the view', async () => {
    const views = { now: aDropView() }
    const { feed, read } = aFeed(views, { timings: { ...timings, pollMs: 60_000 } })

    const streams = [listen(feed, '198.51.100.1'), listen(feed, '198.51.100.2'), listen(feed, '198.51.100.3')]

    expect(await Promise.all(streams.map((stream) => stream.next()))).toEqual([event(views.now), event(views.now), event(views.now)])
    expect(read).toHaveBeenCalledOnce()
  })

  it('sends every change to every stream, once', async () => {
    const views = { now: aDropView() }
    const { feed, read } = aFeed(views)
    const streams = [listen(feed, '198.51.100.1'), listen(feed, '198.51.100.2')]
    await Promise.all(streams.map((stream) => stream.next()))

    const sold = aDropView({ drop: aDrop({ status: 'sold_out' }) })
    views.now = sold
    expect(await Promise.all(streams.map((stream) => stream.next()))).toEqual([event(sold), event(sold)])
    const settled = aDropView({ drop: aDrop({ status: 'settled' }) })
    await until('a few polls with nothing new', () => read.mock.calls.length >= 4)
    views.now = settled
    expect(await streams[0]?.next()).toBe(event(settled))
  })

  it('polls only while a stream is open', async () => {
    const { feed, read } = aFeed({ now: aDropView() })
    const stream = listen(feed, '198.51.100.1')
    await stream.next()

    stream.leave()
    const readsWhenLeft = read.mock.calls.length
    await new Promise((resolve) => setTimeout(resolve, timings.pollMs * 5))

    expect(read.mock.calls.length).toBe(readsWhenLeft)
    expect(await stream.next()).toBe('closed')
  })

  it('serves page loads from its last view for a second, and lets loads at the same moment share one read', async () => {
    const views = { now: aDropView() }
    const { feed, read } = aFeed(views, { timings: { ...timings, freshMs: 50 } })

    expect(await Promise.all([feed.view(), feed.view(), feed.view()])).toEqual([views.now, views.now, views.now])
    expect(await feed.view()).toEqual(views.now)
    expect(read).toHaveBeenCalledOnce()
    await new Promise((resolve) => setTimeout(resolve, 60))
    await feed.view()
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('keeps showing the last view it read through a short API outage, and tells every stream the API is unavailable once that view is stale', async () => {
    const before = aDropView()
    const views: { now: DemoView } = { now: before }
    const { feed } = aFeed(views, { timings: { ...timings, freshMs: 0, staleMs: 100 } })
    const stream = listen(feed, '198.51.100.1')
    expect(await stream.next()).toBe(event(before))

    views.now = { state: 'unavailable' }

    expect(await feed.view()).toEqual(before)
    expect(await stream.next()).toBe(event({ state: 'unavailable' }))
    expect(await feed.view()).toEqual({ state: 'unavailable' })
  })

  it('refuses a stream past its caps for the process and for one address, and takes one again once another leaves', () => {
    const { feed } = aFeed({ now: aDropView() }, { caps: { ...caps, streams: 2, streamsPerAddress: 1 } })
    const first = listen(feed, '198.51.100.1')

    expect(feed.open('198.51.100.1', new AbortController().signal)).toBeUndefined()
    listen(feed, '198.51.100.2')
    expect(feed.open('198.51.100.3', new AbortController().signal)).toBeUndefined()
    first.leave()
    const last = new AbortController()
    onTestFinished(() => {
      last.abort()
    })
    expect(feed.open('198.51.100.3', last.signal)).toBeDefined()
  })

  it('closes a stream whose reader falls behind, rather than queueing for it without end', async () => {
    const views = { now: aDropView() }
    const { feed } = aFeed(views, { caps: { ...caps, queuedMessages: 1 } })
    await feed.view()
    const slow = listen(feed, '198.51.100.1')

    views.now = aDropView({ drop: aDrop({ status: 'ended' }) })
    await new Promise((resolve) => setTimeout(resolve, timings.pollMs * 5))

    expect(await slow.next()).toBe(event(aDropView()))
    expect(await slow.next()).toBe('closed')
  })
})
