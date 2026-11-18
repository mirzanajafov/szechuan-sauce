import { createApp, serve } from './bootstrap.ts'
import { loadWorkerConfig } from './config.ts'
import { WorkerModule } from './worker.module.ts'

const config = loadWorkerConfig(process.env)
await serve(await createApp(WorkerModule.register(config)), config.port)
