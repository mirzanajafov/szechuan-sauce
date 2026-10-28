import { migrate } from '@szechuan/api/migrate'
import pg from 'pg'
import { bots, humans, labBuyer } from './buyers.ts'

const adminUrl = process.env.LAB_DATABASE_ADMIN_URL ?? 'postgresql://szechuan:szechuan@127.0.0.1:5451/postgres'
const template = 'szechuan_lab_template'
const batch = 10_000

function urlOf(database: string): string {
  const url = new URL(adminUrl)
  url.pathname = `/${database}`
  return url.toString()
}

const admin = new pg.Client(adminUrl)
await admin.connect()
const { rowCount } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [template])
if (rowCount === 1) {
  await admin.end()
  throw new Error(`${template} already exists. Drop it by hand to build it again.`)
}
await admin.query(`CREATE DATABASE ${template}`)
await admin.end()

migrate(urlOf(template))

const db = new pg.Client(urlOf(template))
await db.connect()
for (let first = 0; first < humans + bots; first += batch) {
  const buyers = Array.from({ length: Math.min(batch, humans + bots - first) }, (_, offset) => labBuyer(first + offset))
  const accountIds = buyers.map((buyer) => buyer.accountId)
  await db.query('INSERT INTO accounts (id) SELECT unnest($1::uuid[])', [accountIds])
  await db.query('INSERT INTO sessions (id, account_id) SELECT * FROM unnest($1::uuid[], $2::uuid[])', [buyers.map((buyer) => buyer.sessionId), accountIds])
}
await db.query('VACUUM ANALYZE')
await db.end()
console.log(`${template}: ${String(humans)} human and ${String(bots)} bot accounts, each with a session`)
