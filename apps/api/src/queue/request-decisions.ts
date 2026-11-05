import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common'
import type pg from 'pg'
import { Database } from '../database/database.ts'
import { messageOf } from '../periodic.ts'
import { PurchaseRequestsRepository, type QueuedRequest } from './purchase-requests.repository.ts'
import { requestsDecided } from './queue.repository.ts'

type Decided = (request: QueuedRequest) => void

interface Waiting {
  requests: Map<number, Set<Decided>>
  reading: boolean
  wakes: number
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
export class RequestDecisions implements OnApplicationShutdown {
  private readonly logger = new Logger(RequestDecisions.name)
  private readonly waiting = new Map<number, Waiting>()
  private listener: Promise<pg.Client> | undefined
  private client: pg.Client | undefined

  constructor(
    private readonly db: Database,
    private readonly requests: PurchaseRequestsRepository,
  ) {}

  async ready(): Promise<void> {
    await this.listening().catch((error: unknown) => {
      this.logger.warn(`the queue's decision listener could not be opened, so waiting requests read their decisions when their waits end: ${messageOf(error)}`)
    })
  }

  async decided(request: QueuedRequest, waitMs: number): Promise<QueuedRequest> {
    if (request.decision.status !== 'pending' || waitMs <= 0) return request
    await this.ready()
    const { decision, release } = this.register(request)
    try {
      return (await within(decision, waitMs)) ?? (await this.current(request))
    } finally {
      release()
    }
  }

  async onApplicationShutdown(): Promise<void> {
    const opening = this.listener
    this.listener = undefined
    const client = await opening?.catch(() => undefined)
    this.client = undefined
    await client?.end()
  }

  private async current(request: QueuedRequest): Promise<QueuedRequest> {
    const [decided] = await this.requests.decided([request.id])
    return decided ?? request
  }

  private register(request: QueuedRequest): { decision: Promise<QueuedRequest>; release: () => void } {
    const waiting = this.waiting.get(request.dropId) ?? { requests: new Map<number, Set<Decided>>(), reading: false, wakes: 0 }
    this.waiting.set(request.dropId, waiting)
    const listeners = waiting.requests.get(request.id) ?? new Set<Decided>()
    waiting.requests.set(request.id, listeners)
    let decided: Decided = () => undefined
    const decision = new Promise<QueuedRequest>((resolve) => {
      decided = resolve
    })
    listeners.add(decided)
    const release = () => {
      listeners.delete(decided)
      if (listeners.size === 0) waiting.requests.delete(request.id)
      if (waiting.requests.size === 0 && !waiting.reading) this.waiting.delete(request.dropId)
    }
    return { decision, release }
  }

  private async wake(dropId: number): Promise<void> {
    const waiting = this.waiting.get(dropId)
    if (!waiting) return
    waiting.wakes += 1
    if (waiting.reading) return
    waiting.reading = true
    try {
      let read = 0
      while (read < waiting.wakes && waiting.requests.size > 0) {
        read = waiting.wakes
        for (const request of await this.requests.decided([...waiting.requests.keys()])) {
          for (const decided of waiting.requests.get(request.id) ?? []) decided(request)
        }
      }
    } catch (error) {
      this.logger.warn(`reading the decisions of drop ${String(dropId)} failed, so its waiting requests read them at their deadlines: ${messageOf(error)}`)
    } finally {
      waiting.reading = false
      if (waiting.requests.size === 0) this.waiting.delete(dropId)
    }
  }

  private listening(): Promise<pg.Client> {
    this.listener ??= this.listen().catch((error: unknown) => {
      this.listener = undefined
      throw error
    })
    return this.listener
  }

  private async listen(): Promise<pg.Client> {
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
      if (message.payload !== undefined) void this.wake(Number(message.payload))
    })
    try {
      await client.query(`LISTEN ${client.escapeIdentifier(requestsDecided)}`)
    } catch (error) {
      await client.end().catch(() => undefined)
      throw error
    }
    this.client = client
    return client
  }
}
