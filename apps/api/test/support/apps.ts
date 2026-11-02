import type { DynamicModule, Type } from '@nestjs/common'
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify'
import { Test } from '@nestjs/testing'
import { AppModule } from '../../src/app.module.ts'
import { createApp } from '../../src/bootstrap.ts'
import type { WorkerConfig } from '../../src/config.ts'
import { WorkerModule } from '../../src/worker.module.ts'
import { apiConfig, workerConfig } from './builders.ts'
import type { TestDatabase } from './database.ts'

export type Swap = [Type, Type]

interface Instances {
  count?: number
  swap?: Swap
}

async function built(root: DynamicModule, swap?: Swap): Promise<NestFastifyApplication> {
  if (!swap) return createApp(root)
  const module = await Test.createTestingModule({ imports: [root] })
    .overrideProvider(swap[0])
    .useClass(swap[1])
    .compile()
  return module.createNestApplication<NestFastifyApplication>(new FastifyAdapter(), { abortOnError: false })
}

export async function startInstances(db: TestDatabase, poolSize: number, { count = 2, swap }: Instances = {}): Promise<NestFastifyApplication[]> {
  return Promise.all(
    Array.from({ length: count }, async () => {
      const app = await built(AppModule.register(apiConfig(db.url, poolSize)), swap)
      await app.listen(0, '127.0.0.1')
      return app
    }),
  )
}

type WorkerStart = Partial<WorkerConfig> & { swap?: Swap }

export async function startWorker(db: TestDatabase, { swap, ...settings }: WorkerStart = {}): Promise<NestFastifyApplication> {
  const worker = await built(WorkerModule.register({ ...workerConfig(db.url), ...settings }), swap)
  await worker.init()
  return worker
}
