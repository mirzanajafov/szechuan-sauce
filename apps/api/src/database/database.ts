import { Logger, type OnApplicationShutdown } from '@nestjs/common'
import pg from 'pg'
import { connectionWaitMs, type DatabaseConfig } from '../config.ts'

const busyCodes = new Set(['57014', '53300'])
const busyMessages = new Set(['timeout exceeded when trying to connect', 'Connection terminated due to connection timeout'])

export function isDatabaseBusy(error: unknown): boolean {
  if (error instanceof pg.DatabaseError) return error.code !== undefined && busyCodes.has(error.code)
  return error instanceof Error && busyMessages.has(error.message)
}

export class Database implements OnApplicationShutdown {
  readonly pool: pg.Pool
  private readonly logger = new Logger(Database.name)

  constructor(config: DatabaseConfig) {
    this.pool = new pg.Pool({
      connectionString: config.url,
      max: config.poolSize,
      connectionTimeoutMillis: connectionWaitMs,
      statement_timeout: config.statementTimeoutMs,
    })
    this.pool.on('error', (error) => {
      this.logger.error(`idle database connection failed: ${error.message}`)
    })
  }

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end()
  }
}
