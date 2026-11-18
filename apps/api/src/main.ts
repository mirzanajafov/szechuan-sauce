import { AppModule } from './app.module.ts'
import { serve } from './bootstrap.ts'
import { loadApiConfig } from './config.ts'

const config = loadApiConfig(process.env)
await serve(AppModule.register(config), config.port, config.trustedProxies)
