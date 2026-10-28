import { type DynamicModule, Global, Module } from '@nestjs/common'
import type { DatabaseConfig } from '../config.ts'
import { Database } from './database.ts'

@Global()
@Module({})
export class DatabaseModule {
  static register(config: DatabaseConfig): DynamicModule {
    return {
      module: DatabaseModule,
      providers: [{ provide: Database, useFactory: () => new Database(config) }],
      exports: [Database],
    }
  }
}
