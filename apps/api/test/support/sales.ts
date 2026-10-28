import { randomUUID } from 'node:crypto'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { checkRun, createChangeSlot, dropChangeSlot, type Told, type Verdict } from '@szechuan/invariants'
import { now, ProxyLayer, Recorder, toldFrom } from '@szechuan/loadgen'
import { onTestFinished } from 'vitest'
import { AppModule } from '../../src/app.module.ts'
import { createApp } from '../../src/bootstrap.ts'
import type { Approach } from '../../src/drops/drop-status.ts'
import { DropsRepository } from '../../src/drops/drops.repository.ts'
import { SessionTokens } from '../../src/sessions/session-tokens.ts'
import { aDrop, apiConfig, sessionKeys } from './builders.ts'
import type { TestDatabase } from './database.ts'
import { insertBuyers } from './fixtures.ts'

export interface Sale {
  dropId: number
  told: Told
  check(): Promise<Verdict>
}

export async function startInstances(db: TestDatabase, poolSize: number): Promise<NestFastifyApplication[]> {
  return Promise.all(
    [1, 2].map(async () => {
      const app = await createApp(AppModule.register(apiConfig(db.url, poolSize)))
      await app.listen(0, '127.0.0.1')
      return app
    }),
  )
}

export async function runSale(db: TestDatabase, instances: NestFastifyApplication[], approach: Approach, buyers: number, stock: number): Promise<Sale> {
  const [first] = instances
  if (!first) throw new Error('a sale needs an API instance')
  const dropId = await first.get(DropsRepository).create(aDrop({ approach, stock }))
  const changeSlot = `sale_${randomUUID().replaceAll('-', '')}`
  await createChangeSlot(db.url, changeSlot)
  onTestFinished(() => dropChangeSlot(db.url, changeSlot))

  const sessions = await insertBuyers(db.pool, buyers)
  const tokens = new SessionTokens(sessionKeys)
  const proxy = new ProxyLayer(await Promise.all(instances.map((app) => app.getUrl())), 256)
  const recorder = new Recorder(proxy)
  await Promise.all(
    sessions.map((session, buyer) => {
      const key = `buyer-${String(buyer)}-key-1`
      const headers = { authorization: `Bearer ${tokens.sign(session)}`, 'idempotency-key': key }
      return recorder.send(buyer, 'purchase', key, { method: 'POST', path: `/drops/${String(dropId)}/purchase`, headers }, now())
    }),
  )
  await proxy.close()

  const told = toldFrom(recorder.records, (buyer) => {
    const session = sessions[buyer]
    if (!session) throw new Error(`buyer ${String(buyer)} has no session`)
    return session.accountId
  })
  return { dropId, told, check: () => checkRun({ databaseUrl: db.url, changeSlot, dropId, told }) }
}
