import type { DemoView } from '../demo-view.ts'
import { apiClient } from './api-client.ts'
import { readView } from './demo-api.ts'

export interface FeedTimings {
  pollMs: number
  freshMs: number
  staleMs: number
  heartbeatMs: number
}

export interface FeedCaps {
  streams: number
  streamsPerAddress: number
  queuedMessages: number
}

const defaultTimings: FeedTimings = { pollMs: 500, freshMs: 1000, staleMs: 5000, heartbeatMs: 15_000 }
const defaultCaps: FeedCaps = { streams: 1000, streamsPerAddress: 4, queuedMessages: 16 }
const encoder = new TextEncoder()
const heartbeat = encoder.encode(': still here\n\n')

interface Listener {
  readonly address: string
  send(message: Uint8Array): void
}

interface Latest {
  at: number
  answeredAt: number | undefined
  view: DemoView
  json: string
  message: Uint8Array
}

export class LiveFeed {
  private readonly listeners = new Set<Listener>()
  private readonly perAddress = new Map<string, number>()
  private latest: Latest | undefined
  private reading: Promise<DemoView> | undefined
  private timers: NodeJS.Timeout[] = []

  constructor(
    private readonly read: () => Promise<DemoView>,
    private readonly timings: FeedTimings = defaultTimings,
    private readonly caps: FeedCaps = defaultCaps,
  ) {}

  view(): Promise<DemoView> {
    const { latest } = this
    return latest && Date.now() - latest.at < this.timings.freshMs ? Promise.resolve(latest.view) : this.refresh()
  }

  open(address: string, signal: AbortSignal): ReadableStream<Uint8Array> | undefined {
    if (signal.aborted || this.listeners.size >= this.caps.streams || (this.perAddress.get(address) ?? 0) >= this.caps.streamsPerAddress) return undefined
    let listener: Listener | undefined
    const stop = (): boolean => {
      const open = listener !== undefined && this.remove(listener)
      listener = undefined
      return open
    }
    return new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          const end = () => {
            if (stop()) controller.close()
          }
          const added: Listener = {
            address,
            send: (message) => {
              if ((controller.desiredSize ?? 0) > 0) controller.enqueue(message)
              else end()
            },
          }
          listener = added
          this.add(added)
          signal.addEventListener('abort', end, { once: true })
          if (this.latest) added.send(this.latest.message)
          void this.view()
        },
        cancel: () => {
          stop()
        },
      },
      { highWaterMark: this.caps.queuedMessages },
    )
  }

  private add(listener: Listener): void {
    this.listeners.add(listener)
    this.perAddress.set(listener.address, (this.perAddress.get(listener.address) ?? 0) + 1)
    if (this.listeners.size === 1)
      this.timers = [
        setInterval(() => {
          void this.refresh()
        }, this.timings.pollMs),
        setInterval(() => {
          this.broadcast(heartbeat)
        }, this.timings.heartbeatMs),
      ]
  }

  private remove(listener: Listener): boolean {
    if (!this.listeners.delete(listener)) return false
    const left = (this.perAddress.get(listener.address) ?? 1) - 1
    if (left === 0) this.perAddress.delete(listener.address)
    else this.perAddress.set(listener.address, left)
    if (this.listeners.size === 0) for (const timer of this.timers.splice(0)) clearInterval(timer)
    return true
  }

  private refresh(): Promise<DemoView> {
    this.reading ??= this.read()
      .then((view) => this.remember(view))
      .finally(() => {
        this.reading = undefined
      })
    return this.reading
  }

  private remember(read: DemoView): DemoView {
    const now = Date.now()
    const answeredAt = read.state === 'unavailable' ? this.latest?.answeredAt : now
    const lastAnswerHolds = answeredAt !== undefined && now - answeredAt < this.timings.staleMs
    const view = read.state === 'unavailable' && lastAnswerHolds && this.latest ? this.latest.view : read
    const json = JSON.stringify(view)
    const changed = json !== this.latest?.json
    this.latest = { at: now, answeredAt, view, json, message: encoder.encode(`data: ${json}\n\n`) }
    if (changed) this.broadcast(this.latest.message)
    return view
  }

  private broadcast(message: Uint8Array): void {
    for (const listener of this.listeners) listener.send(message)
  }
}

let feed: LiveFeed | undefined

export function liveFeed(): LiveFeed {
  feed ??= new LiveFeed(() => readView(apiClient()))
  return feed
}
