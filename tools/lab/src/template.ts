import { ensureMigratedDatabase, withClient } from '@szechuan/db'
import { bots, humans, labBuyer } from '@szechuan/loadgen'

const template = 'szechuan_lab_template'
const batch = 10_000

async function addBuyers(url: string): Promise<void> {
  await withClient(url, async (db) => {
    for (let first = 0; first < humans + bots; first += batch) {
      const buyers = Array.from({ length: Math.min(batch, humans + bots - first) }, (_, offset) => labBuyer(first + offset))
      const accountIds = buyers.map((buyer) => buyer.accountId)
      await db.query('INSERT INTO accounts (id) SELECT unnest($1::uuid[])', [accountIds])
      await db.query('INSERT INTO sessions (id, account_id) SELECT * FROM unnest($1::uuid[], $2::uuid[])', [buyers.map((buyer) => buyer.sessionId), accountIds])
    }
    await db.query('VACUUM ANALYZE')
  })
}

export async function labTemplate(adminUrl: string): Promise<string> {
  await ensureMigratedDatabase(adminUrl, template, addBuyers)
  return template
}
