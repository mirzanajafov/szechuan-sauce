import { createHash } from 'node:crypto'
import { buildMigratedDatabase, databaseExists, migrationsHash } from '@szechuan/api/databases'
import pg from 'pg'
import { bots, humans, labBuyer } from './buyers.ts'

const adminUrl = process.env.LAB_DATABASE_ADMIN_URL ?? 'postgresql://szechuan:szechuan@127.0.0.1:5451/postgres'
const seed = createHash('sha256')
  .update(JSON.stringify([humans, bots, labBuyer(0), labBuyer(humans + bots - 1)]))
  .digest('hex')
  .slice(0, 8)
const template = `szechuan_lab_${migrationsHash()}_${seed}`
const batch = 10_000

async function addBuyers(url: string): Promise<void> {
  const db = new pg.Client(url)
  await db.connect()
  try {
    for (let first = 0; first < humans + bots; first += batch) {
      const buyers = Array.from({ length: Math.min(batch, humans + bots - first) }, (_, offset) => labBuyer(first + offset))
      const accountIds = buyers.map((buyer) => buyer.accountId)
      await db.query('INSERT INTO accounts (id) SELECT unnest($1::uuid[])', [accountIds])
      await db.query('INSERT INTO sessions (id, account_id) SELECT * FROM unnest($1::uuid[], $2::uuid[])', [buyers.map((buyer) => buyer.sessionId), accountIds])
    }
    await db.query('VACUUM ANALYZE')
  } finally {
    await db.end()
  }
}

if (await databaseExists(adminUrl, template)) {
  console.log(`${template} is already built for the current migrations and buyers`)
} else {
  await buildMigratedDatabase(adminUrl, template, addBuyers)
  console.log(`${template}: ${String(humans)} human and ${String(bots)} bot accounts, each with a session`)
}
