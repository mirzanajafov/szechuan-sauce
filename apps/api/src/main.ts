import { AppModule } from './app.module.ts'
import { createApp, startApi } from './bootstrap.ts'

await startApi((config) => createApp(AppModule.register(config), config.trustedProxies))
