import { Logger } from '@nestjs/common'
import { beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { AppModule } from '../src/app.module.ts'
import { createApp } from '../src/bootstrap.ts'
import { WorkerModule } from '../src/worker.module.ts'

describe('health', () => {
  beforeAll(() => {
    Logger.overrideLogger(false)
  })

  it.each([
    { name: 'api', module: AppModule },
    { name: 'worker', module: WorkerModule },
  ])('answers ok on the $name', async ({ module }) => {
    const app = await createApp(module)
    onTestFinished(() => app.close())
    await app.init()

    const response = await app.inject({ method: 'GET', url: '/health' })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ status: 'ok' })
  })
})
