import { type BeforeApplicationShutdown, Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common'
import type pg from 'pg'
import { Database } from '../database/database.ts'
import { messageOf } from '../periodic.ts'
import { PurchaseRequestsRepository, type QueuedRequest } from './purchase-requests.repository.ts'
import { requestsDecided } from './queue.repository.ts'

const listenerRetryMs = 1000

type Settle = (request: QueuedRequest) => void

interface Waiting {
  requests: Map<number, Set<Settle>>
  wakes: number
  reading: Promise<void> | undefined
}

interface Registration {
  decision: Promise<QueuedRequest>
  release: () => void
}

function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      resolve(undefined)
    }, ms)
  })
  return Promise.race([promise, deadline]).finally(() => {
    clearTimeout(timer)
  })
}

@Injectable()
export class RequestDecisions implements BeforeApplicationShutdown, OnApplicationShutdown {
  private readonly logger = new Logger(RequestDecisions.name)
  private readonly waiting = new Map<number, Waiting>()
  private listener: Promise<pg.Client> | undefined
  private client: pg.Client | undefined
  private retryAt = 0
  private heard = 0
  private closed = false

  constructor(
    private readonly db: Database,
    private readonly requests: PurchaseRequestsRepository,
  ) {}

  notifiesSoFar(): number {
    if (!this.closed && Date.now() >= this.retryAt) void this.connection().catch(() => undefined)
    return this.heard
  }

  async waitFor(request: QueuedRequest, since: number, waitMs: number, deadline: number): Promise<QueuedRequest> {
    if (request.decision.status !== 'pending' || this.closed || Date.now() >= deadline) return request
    const { decision, release } = this.register(request)
    try {
      if (this.heard !== since) void this.wake(request.dropId)
      const notified = await within(decision, Math.min(waitMs, deadline - Date.now()))
      if (notified) return notified
      const reread = this.wake(request.dropId).then(() => undefined)
      return (await within(Promise.race([decision, reread]), deadline - Date.now())) ?? request
    } finally {
      release()
    }
  }

  beforeApplicationShutdown(): void {
    this.closed = true
    for (const [dropId, waiting] of this.waiting) {
      for (const [id, listeners] of waiting.requests) for (const settle of listeners) settle({ id, dropId, decision: { status: 'pending' } })
    }
  }

  async onApplicationShutdown(): Promise<void> {
    const opening = this.listener
    this.listener = undefined
    const client = await opening?.catch(() => undefined)
    this.client = undefined
    await client?.end()
  }

  private register(request: QueuedRequest): Registration {
    const waiting = this.waiting.get(request.dropId) ?? { requests: new Map<number, Set<Settle>>(), wakes: 0, reading: undefined }
    this.waiting.set(request.dropId, waiting)
    const listeners = waiting.requests.get(request.id) ?? new Set<Settle>()
    waiting.requests.set(request.id, listeners)
    const { promise: decision, resolve: settle } = Promise.withResolvers<QueuedRequest>()
    listeners.add(settle)
    const release = () => {
      listeners.delete(settle)
      if (listeners.size === 0) waiting.requests.delete(request.id)
      if (waiting.requests.size === 0 && !waiting.reading) this.waiting.delete(request.dropId)
    }
    return { decision, release }
  }

  private wake(dropId: number): Promise<void> {
    const waiting = this.waiting.get(dropId)
    if (!waiting || waiting.requests.size === 0) return Promise.resolve()
    waiting.wakes += 1
    waiting.reading ??= this.read(dropId, waiting)
    return waiting.reading
  }

  private async read(dropId: number, waiting: Waiting): Promise<void> {
    try {
      let read = 0
      while (read < waiting.wakes && waiting.requests.size > 0) {
        read = waiting.wakes
        for (const request of await this.requests.findDecided([...waiting.requests.keys()])) {
          for (const settle of waiting.requests.get(request.id) ?? []) settle(request)
        }
      }
    } catch (error) {
      this.logger.warn(`reading the decisions of drop ${String(dropId)} failed, so the requests waiting for it may be answered queued: ${messageOf(error)}`)
    } finally {
      waiting.reading = undefined
      if (waiting.requests.size === 0) this.waiting.delete(dropId)
    }
  }

  private connection(): Promise<pg.Client> {
    this.listener ??= this.open().catch((error: unknown) => {
      this.listener = undefined
      this.retryAt = Date.now() + listenerRetryMs
      this.logger.warn(
        `the queue's decision listener could not be opened, so waiting requests read their decisions when their waits end until it opens, tried again in ${String(listenerRetryMs)} ms: ${messageOf(error)}`,
      )
      throw error
    })
    return this.listener
  }

  private async open(): Promise<pg.Client> {
    const client = await this.db.connectAlone('queue decisions')
    const lost = (reason: string) => {
      if (this.client !== client) return
      this.client = undefined
      this.listener = undefined
      this.logger.warn(`the queue's decision listener ${reason}, and the next waiting request opens a new one`)
      client.end().catch(() => undefined)
    }
    client.on('error', (error) => {
      lost(`failed: ${error.message}`)
    })
    client.on('end', () => {
      lost('closed')
    })
    client.on('notification', (message) => {
      if (message.payload === undefined) return
      this.heard += 1
      void this.wake(Number(message.payload))
    })
    try {
      await client.query(`LISTEN ${client.escapeIdentifier(requestsDecided)}`)
    } catch (error) {
      await client.end().catch(() => undefined)
      throw error
    }
    this.client = client
    this.heard += 1
    for (const dropId of this.waiting.keys()) void this.wake(dropId)
    return client
  }
}
