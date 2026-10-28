import { Logger, type OnApplicationShutdown } from '@nestjs/common'
import pg from 'pg'
import { connectionWaitMs, type DatabaseConfig } from '../config.ts'

export class Database implements OnApplicationShutdown {
  readonly pool: pg.Pool
  private readonly logger = new Logger(Database.name)

  constructor(config: DatabaseConfig) {
    this.pool = new pg.Pool({
      connectionString: config.url,
      max: config.poolSize,
      connectionTimeoutMillis: connectionWaitMs,
      statement_timeout: config.statementTimeoutMs,
      options: `-c transaction_timeout=${String(config.statementTimeoutMs)}`,
    })
    this.pool.on('error', (error) => {
      this.logger.error(`idle database connection failed: ${error.message}`)
    })
  }

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end()
  }
}
