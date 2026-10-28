import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify'
import { Test } from '@nestjs/testing'
import { describe, expect, it, onTestFinished } from 'vitest'
import { AppModule } from '../src/app.module.ts'
import { WorkerModule } from '../src/worker.module.ts'

describe('health', () => {
  it.each([
    { name: 'api', module: AppModule },
    { name: 'worker', module: WorkerModule },
  ])('answers ok on the $name', async ({ module }) => {
    const moduleRef = await Test.createTestingModule({ imports: [module] }).compile()
    const app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter(), { logger: false })
    onTestFinished(() => app.close())
    await app.init()
    await app.getHttpAdapter().getInstance().ready()

    const response = await app.inject({ method: 'GET', url: '/health' })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ status: 'ok' })
  })
})
