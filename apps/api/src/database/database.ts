import { Logger, type OnApplicationShutdown } from '@nestjs/common'
import pg from 'pg'
import { connectionWaitMs, type DatabaseConfig } from '../config.ts'

const busyCodes = new Set(['57014', '53300'])
const busyMessages = new Set(['timeout exceeded when trying to connect', 'Connection terminated due to connection timeout'])
const uniqueViolation = '23505'
const connectionEndingCodes = ['57P', '08']
const foreignKeyViolation = '23503'

export function isDatabaseBusy(error: unknown): boolean {
  if (error instanceof pg.DatabaseError) return error.code !== undefined && busyCodes.has(error.code)
  return error instanceof Error && busyMessages.has(error.message)
}

export function isConnectionEnding(error: unknown): boolean {
  return error instanceof pg.DatabaseError && connectionEndingCodes.some((prefix) => error.code?.startsWith(prefix))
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

export async function databaseNow(connection: pg.Pool | pg.ClientBase): Promise<Date> {
  const { rows } = await connection.query<{ now: Date }>('SELECT clock_timestamp() AS now')
  const [row] = rows
  if (!row) throw new Error('reading the database clock returned no row')
  return row.now
}

export class Database implements OnApplicationShutdown {
  readonly pool: pg.Pool
  private readonly logger = new Logger(Database.name)
  private readonly clientConfig: pg.ClientConfig

  constructor(config: DatabaseConfig) {
    this.clientConfig = { connectionString: config.url, connectionTimeoutMillis: connectionWaitMs, statement_timeout: config.statementTimeoutMs }
    this.pool = new pg.Pool({ ...this.clientConfig, max: config.poolSize })
    this.pool.on('error', (error) => {
      this.logger.error(`idle database connection failed: ${error.message}`)
    })
    const failedInUse = (error: Error) => {
      this.logger.error(`database connection in use failed: ${error.message}`)
    }
    this.pool.on('acquire', (client) => client.on('error', failedInUse))
    this.pool.on('release', (_error, client) => client.removeListener('error', failedInUse))
  }

  async connectAlone(applicationName: string): Promise<pg.Client> {
    const client = new pg.Client({ ...this.clientConfig, application_name: applicationName })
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
