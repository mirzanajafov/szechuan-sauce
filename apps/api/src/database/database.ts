import { Logger, type OnApplicationShutdown } from '@nestjs/common'
import pg from 'pg'
import { connectionWaitMs, type DatabaseConfig } from '../config.ts'

const busyCodes = new Set(['57014', '53300'])
const busyMessages = new Set(['timeout exceeded when trying to connect', 'Connection terminated due to connection timeout'])
const uniqueViolation = '23505'
const foreignKeyViolation = '23503'

export function isDatabaseBusy(error: unknown): boolean {
  if (error instanceof pg.DatabaseError) return error.code !== undefined && busyCodes.has(error.code)
  return error instanceof Error && busyMessages.has(error.message)
}

function violates(error: unknown, code: string, constraint: string): boolean {
  return error instanceof pg.DatabaseError && error.code === code && error.constraint === constraint
}

export function isUniqueViolation(error: unknown, constraint: string): boolean {
  return violates(error, uniqueViolation, constraint)
}

export function isForeignKeyViolation(error: unknown, constraint: string): boolean {
  return violates(error, foreignKeyViolation, constraint)
}

export class Database implements OnApplicationShutdown {
  readonly pool: pg.Pool
  private readonly logger = new Logger(Database.name)

  constructor(private readonly config: DatabaseConfig) {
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

  async connectAlone(applicationName: string): Promise<pg.Client> {
    const client = new pg.Client({
      connectionString: this.config.url,
      connectionTimeoutMillis: connectionWaitMs,
      statement_timeout: this.config.statementTimeoutMs,
      application_name: applicationName,
    })
    await client.connect()
    return client
  }

  async transaction<T>(work: (client: pg.PoolClient) => Promise<T>, keep: (result: T) => boolean = () => true): Promise<T> {
    const client = await this.pool.connect()
    let broken = false
    try {
      await client.query('BEGIN')
      const result = await work(client)
      await client.query(keep(result) ? 'COMMIT' : 'ROLLBACK')
      return result
    } catch (error) {
      broken = await client.query('ROLLBACK').then(
        () => false,
        () => true,
      )
      throw error
    } finally {
      client.release(broken)
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end()
  }
}
