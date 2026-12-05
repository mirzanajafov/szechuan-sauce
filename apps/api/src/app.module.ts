import { type DynamicModule, Module } from '@nestjs/common'
import { APP_FILTER } from '@nestjs/core'
import { BusyFilter } from './busy.ts'
import type { ApiConfig } from './config.ts'
import { DatabaseModule } from './database/database.module.ts'
import { DemoApiModule } from './demo/demo-api.module.ts'
import { DropsApiModule } from './drops/drops-api.module.ts'
import { eventLoopDelayLog } from './event-loop-delay.ts'
import { HealthModule } from './health/health.module.ts'
import { LimitsModule } from './limits/limits.module.ts'
import { PurchasesModule } from './purchases/purchases.module.ts'
import { RedisModule } from './redis/redis.module.ts'
import { ReservationsApiModule } from './reservations/reservations-api.module.ts'
import { RoomModule } from './room/room.module.ts'
import { SessionsModule } from './sessions/sessions.module.ts'
import { derivedKey } from './tokens/signed-tokens.ts'
import { TokensModule } from './tokens/tokens.module.ts'

@Module({})
export class AppModule {
  static register(config: ApiConfig): DynamicModule {
    return {
      module: AppModule,
      imports: [
        HealthModule,
        DatabaseModule.register(config.database),
        RedisModule.register(config.redisUrl),
        LimitsModule.register(config.limits, config.redisUrl),
        TokensModule.register(config.sessionKeys),
        SessionsModule,
        DropsApiModule,
        PurchasesModule,
        ReservationsApiModule,
        RoomModule.register(config.powDifficulty, derivedKey(config.sessionKeys[0].secret, 'order'), config.lineOrder),
        ...(config.demo ? [DemoApiModule.register(config.demo)] : []),
      ],
      providers: [{ provide: APP_FILTER, useClass: BusyFilter }, ...(config.eventLoopLog ? [eventLoopDelayLog] : [])],
    }
  }
}
