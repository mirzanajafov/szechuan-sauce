import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const dbDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const migrations = join(dbDir, 'prisma', 'migrations')
const prismaCli = join(dirname(createRequire(import.meta.url).resolve('prisma/package.json')), 'build', 'index.js')
const duplicateDatabase = '42P04'
const objectInUse = '55006'
const noSuchDatabase = '3D000'
const testDatabaseKinds = ['szechuan_test', 'szechuan_shadow'] as const
const stampedTestDatabase = new RegExp(String.raw`^(?:${testDatabaseKinds.join('|')})_(\d{10})_[0-9a-f]{32}$`)
const leftoverAfterMs = 60 * 60_000
const localHosts = new Set(['localhost', '127.0.0.1'])

type TestDatabaseKind = (typeof testDatabaseKinds)[number]

export const testAdminUrl = process.env.TEST_DATABASE_ADMIN_URL ?? 'postgresql://szechuan:szechuan@127.0.0.1:5451/postgres'

function runPrisma(args: string[], env: Record<string, string>): string {
  return execFileSync(process.execPath, [prismaCli, ...args], { cwd: dbDir, env: { ...process.env, ...env }, encoding: 'utf8', stdio: 'pipe' })
}

export function migrationsDiff(shadowDatabaseUrl: string): string {
  return runPrisma(['migrate', 'diff', '--from-migrations', 'prisma/migrations', '--to-schema', 'prisma/schema.prisma'], {
    SHADOW_DATABASE_URL: shadowDatabaseUrl,
  })
}

export function migrationsHash(): string {
  const hash = createHash('sha256')
  const files = readdirSync(migrations, { recursive: true, encoding: 'utf8' }).map((file) => file.replaceAll('\\', '/'))
  for (const file of files.sort()) {
    if (file.endsWith('.sql') || file.endsWith('.toml')) hash.update(file).update(readFileSync(join(migrations, file)))
  }
  return hash.digest('hex').slice(0, 16)
}

export function testTemplate(): string {
  return `szechuan_template_${migrationsHash()}`
}

export function uniqueDatabaseName(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll('-', '')}`
}

export function testDatabaseName(kind: TestDatabaseKind, now = new Date()): string {
  return uniqueDatabaseName(`${kind}_${String(Math.floor(now.getTime() / 1000))}`)
}

export function databaseUrl(adminUrl: string, name: string): string {
  const url = new URL(adminUrl)
  url.pathname = `/${name}`
  return url.toString()
}

export type Client = pg.Client

export async function withClient<T>(url: string, work: (client: Client) => Promise<T>): Promise<T> {
  const client = new pg.Client(url)
  client.on('error', () => undefined)
  await client.connect()
  try {
    return await work(client)
  } finally {
    await client.end()
  }
}

async function databaseExists(adminUrl: string, name: string): Promise<boolean> {
  return withClient(adminUrl, async (admin) => (await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rowCount === 1)
}

export async function createDatabase(adminUrl: string, name: string, template?: string): Promise<void> {
  const from = template ? ` TEMPLATE ${pg.escapeIdentifier(template)}` : ''
  await withClient(adminUrl, (admin) => admin.query(`CREATE DATABASE ${pg.escapeIdentifier(name)}${from}`))
}

export async function dropDatabase(adminUrl: string, name: string): Promise<'dropped' | 'forced'> {
  const database = pg.escapeIdentifier(name)
  return withClient(adminUrl, async (admin) => {
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${database}`)
      return 'dropped'
    } catch (error) {
      if (!(error instanceof pg.DatabaseError && error.code === objectInUse)) throw error
    }
    const {
      rows: [connected],
    } = await admin.query<{ backends: number }>(
      "SELECT count(*)::int AS backends FROM pg_stat_activity WHERE datname = $1 AND backend_type = 'client backend'",
      [name],
    )
    if (!connected || connected.backends === 0) {
      await admin.query(`DROP DATABASE IF EXISTS ${database}`)
      return 'dropped'
    }
    await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`)
    return 'forced'
  })
}

export async function dropTestDatabase(adminUrl: string, name: string): Promise<void> {
  if ((await dropDatabase(adminUrl, name)) === 'forced') throw new Error(`a test left a connection open on its database ${name}`)
}

export function pointsAtLocalhost(adminUrl: string): boolean {
  return localHosts.has(new URL(adminUrl).hostname)
}

export async function dropLeftoverTestDatabases(adminUrl: string, now: Date): Promise<string[]> {
  return withClient(adminUrl, async (admin) => {
    const { rows } = await admin.query<{ datname: string }>(
      "SELECT datname FROM pg_database d WHERE NOT EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.datname = d.datname AND a.backend_type = 'client backend')",
    )
    const dropped: string[] = []
    for (const { datname } of rows) {
      const createdSecond = stampedTestDatabase.exec(datname)?.[1]
      if (createdSecond === undefined || Number(createdSecond) * 1000 >= now.getTime() - leftoverAfterMs) continue
      try {
        await admin.query(`DROP DATABASE ${pg.escapeIdentifier(datname)}`)
        dropped.push(datname)
      } catch (error) {
        if (!(error instanceof pg.DatabaseError && (error.code === objectInUse || error.code === noSuchDatabase))) throw error
      }
    }
    return dropped
  })
}

export async function ensureMigratedDatabase(adminUrl: string, name: string, fill?: (url: string) => Promise<void>): Promise<boolean> {
  if (await databaseExists(adminUrl, name)) return false
  return buildMigratedDatabase(adminUrl, name, fill)
}

async function buildMigratedDatabase(adminUrl: string, name: string, fill?: (url: string) => Promise<void>): Promise<boolean> {
  const building = uniqueDatabaseName('szechuan_building')
  await createDatabase(adminUrl, building)
  try {
    const url = databaseUrl(adminUrl, building)
    runPrisma(['migrate', 'deploy'], { DATABASE_URL: url })
    if (fill) await fill(url)
    await withClient(adminUrl, (admin) => admin.query(`ALTER DATABASE ${pg.escapeIdentifier(building)} RENAME TO ${pg.escapeIdentifier(name)}`))
    return true
  } catch (error) {
    try {
      await dropDatabase(adminUrl, building)
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], `building ${name} failed, and its unfinished copy ${building} could not be dropped`, { cause: cleanup })
    }
    if (error instanceof pg.DatabaseError && error.code === duplicateDatabase) return false
    throw error
  }
}
