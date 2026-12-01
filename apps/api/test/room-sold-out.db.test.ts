import { Logger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import type { IssuedChallenge, JoinAnswer, PurchaseAnswer, StatusAnswer } from '@szechuan/contracts'
import { solve } from '@szechuan/pow'
import { Redis } from 'ioredis'
import { beforeAll, describe, expect, it } from 'vitest'
import { AppModule } from '../src/app.module.ts'
import { createApp } from '../src/bootstrap.ts'
import { DropJob } from '../src/drops/drop-job.ts'
import { DropsRepository } from '../src/drops/drops.repository.ts'
import { roomKeys } from '../src/room/line-scripts.ts'
import { RoomAdmissions } from '../src/room/room-admissions.ts'
import type { SessionClaims } from '../src/sessions/session-tokens.ts'
import { startWorker } from './support/apps.ts'
import { aDrop, apiConfig } from './support/builders.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'
import { insertBuyers } from './support/fixtures.ts'
import { cancel, signed } from './support/requests.ts'
import { until } from './support/until.ts'

let db: TestDatabase
let api: NestFastifyApplication
let worker: NestFastifyApplication
let redis: Redis

beforeAll(async () => {
  Logger.overrideLogger(false)
  db = await createTestDatabase()
  return () => db.drop()
})

beforeAll(async () => {
  api = await createApp(AppModule.register(apiConfig(db.url)))
  await api.init()
  worker = await startWorker(db)
  redis = api.get(Redis)
  return async () => {
    await worker.close()
    await api.close()
  }
})

interface InLine {
  buyer: SessionClaims
  ticket: string
}

const bearer = (buyer: SessionClaims) => ({ authorization: `Bearer ${signed(buyer)}` })

async function joined(dropId: number, buyer: SessionClaims): Promise<InLine> {
  const room = `/drops/${String(dropId)}/room`
  const { challenge, difficulty } = (await api.inject({ method: 'POST', url: `${room}/challenge`, headers: bearer(buyer) })).json<IssuedChallenge>()
  const payload = { challenge, solution: solve(challenge, difficulty).solution }
  const answer = (await api.inject({ method: 'POST', url: `${room}/join`, headers: bearer(buyer), payload })).json<JoinAnswer>()
  if (answer.outcome !== 'joined') throw new Error(`the join was answered ${answer.outcome}`)
  return { buyer, ticket: answer.ticket }
}

async function lineOf(dropId: number, count: number): Promise<InLine[]> {
  const places = await Promise.all((await insertBuyers(db.pool, count)).map((buyer) => joined(dropId, buyer)))
  const keys = await Promise.all(places.map(({ buyer }) => redis.zscore(roomKeys(dropId).line, buyer.accountId)))
  return places.map((place, index) => ({ place, key: Number(keys[index]) })).sort((a, b) => a.key - b.key).map(({ place }) => place)
}

async function told(dropId: number, { buyer, ticket }: InLine) {
  await redis.hdel(roomKeys(dropId).polled, buyer.accountId)
  const response = await api.inject({ method: 'GET', url: `/drops/${String(dropId)}/room/status`, headers: { ...bearer(buyer), ticket } })
  return { status: response.statusCode, answer: response.json<StatusAnswer>() }
}

describe('a sold-out room drop whose unit keeps coming back', () => {
  it('never tells a buyer the sold out is final while a hold is live, and tells the last of the line once the drop has ended', async () => {
    const dropId = await api.get(DropsRepository).create(aDrop({ room: true, admissionRate: 100, stock: 1 }))
    await db.pool.query(`UPDATE drops SET status = 'selling' WHERE id = $1`, [dropId])
    const [first, second, third, fourth] = await lineOf(dropId, 4)
    if (!first || !second || !third || !fourth) throw new Error('four buyers joined')
    const admissions = worker.get(RoomAdmissions)
    let tickAt = 0
    const tick = async () => {
      tickAt += 100
      await admissions.tick(tickAt)
    }
    const holds = async (place: InLine): Promise<string> => {
      await tick()
      const admitted = (await told(dropId, place)).answer
      if (admitted.outcome !== 'admitted') throw new Error(`the buyer was told ${admitted.outcome}, not admitted`)
      const response = await api.inject({
        method: 'POST',
        url: `/drops/${String(dropId)}/purchase`,
        headers: { ...bearer(place.buyer), 'idempotency-key': `key-${place.buyer.accountId.slice(0, 8)}`, admission: admitted.admission },
      })
      const held = response.json<PurchaseAnswer>()
      if (held.outcome !== 'held') throw new Error(`the purchase was answered ${held.outcome}`)
      await until('the buyer left outstanding', async () => (await redis.zscore(roomKeys(dropId).outstanding, place.buyer.accountId)) === null)
      await tick()
      return held.reservation.id
    }
    const notFinal = { status: 409, answer: { outcome: 'sold_out', final: false } }
    await tick()

    const firstHold = await holds(first)
    expect(await told(dropId, third)).toMatchObject(notFinal)
    expect(await told(dropId, fourth)).toMatchObject(notFinal)
    await cancel(api, firstHold, first.buyer)

    const secondHold = await holds(second)
    expect(await told(dropId, fourth)).toMatchObject(notFinal)
    await cancel(api, secondHold, second.buyer)

    const thirdHold = await holds(third)
    expect(await told(dropId, fourth)).toMatchObject(notFinal)
    await db.pool.query(`UPDATE reservations SET status = 'confirmed', confirmed_at = now() WHERE id = $1`, [thirdHold])
    await worker.get(DropJob).tick()
    await tick()

    expect(await told(dropId, fourth)).toMatchObject({ status: 409, answer: { outcome: 'sold_out', final: true } })
  })
})
