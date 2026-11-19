import type { DynamicModule } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { AppModule } from '../../src/app.module.ts'
import { createApp } from '../../src/bootstrap.ts'
import type { ApiConfig, WorkerConfig } from '../../src/config.ts'
import { WorkerModule } from '../../src/worker.module.ts'
import { apiConfig, workerConfig } from './builders.ts'
import type { TestDatabase } from './database.ts'
import { overridden, type Swap } from './overridden.ts'

interface Instances {
  count?: number
  swap?: Swap
  config?: Partial<ApiConfig>
}

const built = (root: DynamicModule, swap?: Swap, trustProxy: readonly string[] = []): Promise<NestFastifyApplication> =>
  swap ? overridden(root, [swap], { trustProxy, logger: false }) : createApp(root, trustProxy)

export async function startInstances(db: TestDatabase, poolSize: number, { count = 2, swap, config }: Instances = {}): Promise<NestFastifyApplication[]> {
  const settings = { ...apiConfig(db.url, poolSize), ...config }
  return Promise.all(
    Array.from({ length: count }, async () => {
      const app = await built(AppModule.register(settings), swap, settings.trustedProxies)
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
