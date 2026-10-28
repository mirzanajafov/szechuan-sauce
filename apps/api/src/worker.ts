import { serve } from './bootstrap.ts'
import { readPort } from './config.ts'
import { WorkerModule } from './worker.module.ts'

await serve(WorkerModule, readPort(process.env, 'WORKER_PORT', 3151))
