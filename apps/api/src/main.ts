import { AppModule } from './app.module.ts'
import { readPort } from './config.ts'
import { serve } from './serve.ts'

await serve(AppModule, readPort(process.env, 'PORT', 3150))
