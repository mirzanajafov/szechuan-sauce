import { Logger } from '@nestjs/common'
import { AppModule } from './app.module.ts'
import { createApp, serve } from './bootstrap.ts'
import { configWarnings, loadApiConfig } from './config.ts'

const config = loadApiConfig(process.env)
const logger = new Logger('ApiConfig')
for (const warning of configWarnings(config)) logger.warn(warning)
await serve(await createApp(AppModule.register(config), config.trustedProxies), config.port)
