import { Logger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { beforeAll, describe, expect, it } from 'vitest'
import { AppModule } from '../src/app.module.ts'
import { createApp } from '../src/bootstrap.ts'
import { DropsRepository } from '../src/drops/drops.repository.ts'
import { aDrop, apiConfig } from './support/builders.ts'
import { createTestDatabase, type TestDatabase } from './support/database.ts'

let db: TestDatabase
let app: NestFastifyApplication
let drops: DropsRepository

beforeAll(async () => {
  Logger.overrideLogger(false)
  db = await createTestDatabase()
  return () => db.drop()
})

beforeAll(async () => {
  app = await createApp(AppModule.register(apiConfig(db.url)))
  await app.init()
  drops = app.get(DropsRepository)
  return () => app.close()
})

describe('creating a drop', () => {
  it('gives a counter approach its stock row and no slots', async () => {
    const id = await drops.create(aDrop({ stock: 5, approach: 'update' }))

    const stock = await db.pool.query('SELECT available FROM drop_stock WHERE drop_id = $1', [id])
    const slots = await db.pool.query('SELECT slot FROM drop_slots WHERE drop_id = $1', [id])
    expect(stock.rows).toEqual([{ available: 5 }])
    expect(slots.rows).toEqual([])
  })

  it('gives redis its slots 1 to N and no counter', async () => {
    const id = await drops.create(aDrop({ stock: 4, approach: 'redis' }))

    const stock = await db.pool.query('SELECT available FROM drop_stock WHERE drop_id = $1', [id])
    const slots = await db.pool.query<{ slot: number }>('SELECT slot FROM drop_slots WHERE drop_id = $1 ORDER BY slot', [id])
    expect(stock.rows).toEqual([])
    expect(slots.rows.map((row) => row.slot)).toEqual([1, 2, 3, 4])
  })
})

describe('reading a drop', () => {
  it('answers with its configuration and its state', async () => {
    const config = aDrop({ name: 'evening drop', stock: 7 })
    const id = await drops.create(config)

    const response = await app.inject({ method: 'GET', url: `/drops/${String(id)}` })

    const { rows } = await db.pool.query<{ created_at: Date }>('SELECT created_at FROM drops WHERE id = $1', [id])
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({
      id,
      name: 'evening drop',
      stock: 7,
      approach: 'update',
      room: false,
      opensAt: config.opensAt.toISOString(),
      startsAt: config.startsAt.toISOString(),
      endsAt: config.endsAt.toISOString(),
      holdSeconds: 10,
      admissionRate: null,
      status: 'scheduled',
      endedAt: null,
      settledAt: null,
      createdAt: rows[0]?.created_at.toISOString(),
    })
  })

  it('answers 404 for a drop that does not exist', async () => {
    expect((await app.inject({ method: 'GET', url: '/drops/999999' })).statusCode).toBe(404)
  })

  it.each(['abc', '0', '-1', '1.5', '100000000000000000000', '9007199254740993'])('answers 400 for the id "%s" before it reaches Postgres', async (id) => {
    expect((await app.inject({ method: 'GET', url: `/drops/${id}` })).statusCode).toBe(400)
  })
})
