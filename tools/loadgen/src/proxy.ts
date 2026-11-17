import { request } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import { Pool } from 'undici'
import { now } from './clock.ts'

export interface Exchange {
  method: 'GET' | 'POST'
  path: string
  headers: Record<string, string>
  body?: string
}

export interface Answered {
  kind: 'answered'
  status: number
  body: unknown
  leftQueueAt: number
  endedAt: number
}

interface Failed {
  kind: 'failed'
  leftQueueAt: number | null
  endedAt: number
}

export type Delivery = Answered | Failed | { kind: 'dropped'; endedAt: number } | { kind: 'timed_out'; leftQueueAt: number; endedAt: number }

type Attempt = Answered | Failed | 'next'

interface Waiter {
  sentAt: number
  grant: () => void
  move: () => void
  gaveUp: boolean
}

class Line {
  private waiters: Waiter[] = []
  private head = 0

  join(waiter: Waiter): void {
    const last = this.waiters.at(-1)
    if (!last || last.sentAt <= waiter.sentAt) {
      this.waiters.push(waiter)
      return
    }
    let low = this.head
    let high = this.waiters.length
    while (low < high) {
      const middle = Math.floor((low + high) / 2)
      if ((this.waiters[middle]?.sentAt ?? -Infinity) <= waiter.sentAt) low = middle + 1
      else high = middle
    }
    this.waiters.splice(low, 0, waiter)
  }

  next(): Waiter | undefined {
    let next: Waiter | undefined
    while (!next && this.head < this.waiters.length) {
      const waiter = this.waiters[this.head]
      this.head += 1
      if (waiter && !waiter.gaveUp) next = waiter
    }
    if (this.head > 1024 && this.head * 2 > this.waiters.length) {
      this.waiters = this.waiters.slice(this.head)
      this.head = 0
    }
    return next
  }
}

export interface BalancerCounts {
  origin: string
  failures: number
  checks: number
  markedOut: number
}

interface Instance extends BalancerCounts {
  pool: Pool
  inFlight: number
  waiting: Line
  failedAt: number
  checkPassed: boolean
  watching: Promise<void> | undefined
}

const connectTimeoutMs = 3000
const failDurationMs = 500
const healthIntervalMs = 500
const healthTimeoutMs = 250
const lateAnswerLimitMs = 30_000
export const longestAnswerWaitMs = connectTimeoutMs + lateAnswerLimitMs
export const connectionsPerInstance = 256

export function connectionsPerShard(perInstance: number, shards: number): number {
  if (perInstance % shards !== 0) throw new Error(`${String(shards)} shards cannot split ${String(perInstance)} connections evenly`)
  return perInstance / shards
}

const cannotConnect = new Set(['ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH'])
const connectionLost = new Set(['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET'])

function codeOf(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined
}

export function failsInstance(error: unknown): boolean {
  const code = codeOf(error)
  return code !== undefined && (cannotConnect.has(code) || connectionLost.has(code))
}

export class ProxyLayer {
  private readonly instances: Instance[]
  private readonly connections: number
  private readonly lateAnswers = new Set<Promise<void>>()
  private readonly closing = new AbortController()
  private turn = 0

  constructor(origins: readonly string[], connections: number) {
    this.connections = connections
    this.instances = origins.map((origin) => ({
      origin,
      pool: new Pool(origin, { connections, connectTimeout: connectTimeoutMs, headersTimeout: lateAnswerLimitMs, bodyTimeout: lateAnswerLimitMs }),
      inFlight: 0,
      waiting: new Line(),
      failures: 0,
      checks: 0,
      markedOut: 0,
      failedAt: -Infinity,
      checkPassed: true,
      watching: undefined,
    }))
  }

  async send(exchange: Exchange, deadline: number, onLate: (late: Answered) => void): Promise<Delivery> {
    const sentAt = now()
    const first = this.turn
    this.turn = (this.turn + 1) % this.instances.length
    for (let tried = 0; tried < this.instances.length; tried += 1) {
      const instance = this.instances[(first + tried) % this.instances.length]
      if (!instance || instance.watching) continue
      const delivery = await this.sendTo(instance, exchange, sentAt, deadline, onLate)
      if (delivery !== 'next') return delivery
    }
    return { kind: 'failed', leftQueueAt: null, endedAt: now() }
  }

  get balancer(): BalancerCounts[] {
    return this.instances.map(({ origin, failures, checks, markedOut }) => ({ origin, failures, checks, markedOut }))
  }

  get connectionCount(): number {
    return this.connections * this.instances.length
  }

  async close(): Promise<void> {
    await Promise.all(this.lateAnswers)
    this.closing.abort()
    await Promise.all(this.instances.map((instance) => instance.watching).filter((watching) => watching !== undefined))
    await Promise.all(this.instances.map((instance) => instance.pool.close()))
  }

  private countFailure(instance: Instance): void {
    instance.failedAt = now()
    instance.failures += 1
    if (!instance.watching) {
      instance.markedOut += 1
      instance.watching = this.watch(instance)
    }
    for (let waiter = instance.waiting.next(); waiter; waiter = instance.waiting.next()) waiter.move()
  }

  private async watch(instance: Instance): Promise<void> {
    do {
      const checkedAt = now()
      const passed = await this.healthOf(instance)
      instance.checkPassed = passed && checkedAt >= instance.failedAt
      const nextLook = instance.checkPassed ? instance.failedAt + failDurationMs : checkedAt + healthIntervalMs
      await sleep(Math.max(0, nextLook - now()), undefined, { signal: this.closing.signal }).catch(() => undefined)
    } while (!this.closing.signal.aborted && !recovered(instance))
    instance.watching = undefined
  }

  private healthOf(instance: Instance): Promise<boolean> {
    instance.checks += 1
    return new Promise((resolve) => {
      const asking = request(`${instance.origin}/health`, { agent: false, signal: AbortSignal.timeout(healthTimeoutMs) }, (response) => {
        const status = response.statusCode ?? 0
        response.on('error', () => {
          resolve(false)
        })
        response.on('end', () => {
          resolve(status >= 200 && status < 300)
        })
        response.resume()
      })
      asking.on('error', () => {
        resolve(false)
      })
      asking.end()
    })
  }

  private async sendTo(instance: Instance, exchange: Exchange, sentAt: number, deadline: number, onLate: (late: Answered) => void): Promise<Delivery | 'next'> {
    const turn = now() < deadline ? await this.acquire(instance, sentAt, deadline) : 'gave_up'
    if (turn === 'moved') return 'next'
    if (turn === 'gave_up') return { kind: 'dropped', endedAt: now() }
    const leftQueueAt = now()
    const attempt = this.attempt(instance, exchange, leftQueueAt).finally(() => {
      this.release(instance)
    })
    let timer: NodeJS.Timeout | undefined
    const deadlinePassed = new Promise<'timed_out'>((resolve) => {
      timer = setTimeout(
        () => {
          resolve('timed_out')
        },
        Math.max(0, deadline - leftQueueAt),
      )
    })
    const first = await Promise.race([attempt, deadlinePassed])
    clearTimeout(timer)
    if (first !== 'timed_out') return first
    const lateAnswer = attempt.then((late) => {
      if (late !== 'next' && late.kind === 'answered') onLate(late)
      this.lateAnswers.delete(lateAnswer)
    })
    this.lateAnswers.add(lateAnswer)
    return { kind: 'timed_out', leftQueueAt, endedAt: now() }
  }

  private async attempt(instance: Instance, exchange: Exchange, leftQueueAt: number): Promise<Attempt> {
    try {
      const response = await instance.pool.request({ method: exchange.method, path: exchange.path, headers: exchange.headers, body: exchange.body ?? null })
      const text = await response.body.text()
      const endedAt = now()
      return { kind: 'answered', status: response.statusCode, body: parseBody(text), leftQueueAt, endedAt }
    } catch (error) {
      if (failsInstance(error)) this.countFailure(instance)
      const code = codeOf(error)
      if (code !== undefined && cannotConnect.has(code)) return 'next'
      return { kind: 'failed', leftQueueAt, endedAt: now() }
    }
  }

  private async acquire(instance: Instance, sentAt: number, deadline: number): Promise<'granted' | 'gave_up' | 'moved'> {
    if (instance.inFlight < this.connections) {
      instance.inFlight += 1
      return 'granted'
    }
    return new Promise((resolve) => {
      const waiter: Waiter = {
        sentAt,
        gaveUp: false,
        grant: () => {
          clearTimeout(timer)
          instance.inFlight += 1
          resolve('granted')
        },
        move: () => {
          clearTimeout(timer)
          resolve('moved')
        },
      }
      const timer = setTimeout(
        () => {
          waiter.gaveUp = true
          resolve('gave_up')
        },
        Math.max(0, deadline - now()),
      )
      instance.waiting.join(waiter)
    })
  }

  private release(instance: Instance): void {
    instance.inFlight -= 1
    instance.waiting.next()?.grant()
  }
}

function recovered(instance: Instance): boolean {
  return instance.checkPassed && now() - instance.failedAt >= failDurationMs
}

function parseBody(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}
