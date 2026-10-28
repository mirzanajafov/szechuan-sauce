import { AppModule } from './app.module.ts'
import { serve } from './bootstrap.ts'
import { readPort } from './config.ts'

await serve(AppModule, readPort(process.env, 'PORT', 3150))
