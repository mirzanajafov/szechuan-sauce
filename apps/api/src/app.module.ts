import { type DynamicModule, Module } from '@nestjs/common'
import type { ApiConfig } from './config.ts'
import { DatabaseModule } from './database/database.module.ts'
import { DropsApiModule } from './drops/drops-api.module.ts'
import { HealthModule } from './health/health.module.ts'
import { PurchasesModule } from './purchases/purchases.module.ts'
import { SessionsModule } from './sessions/sessions.module.ts'

@Module({})
export class AppModule {
  static register(config: ApiConfig): DynamicModule {
    return {
      module: AppModule,
      imports: [HealthModule, DatabaseModule.register(config.database), SessionsModule.register(config.sessionKeys), DropsApiModule, PurchasesModule],
    }
  }
}
