import { serve } from './bootstrap.ts'
import { loadWorkerConfig } from './config.ts'
import { WorkerModule } from './worker.module.ts'

const config = loadWorkerConfig(process.env)
await serve(WorkerModule.register(config), config.port)
