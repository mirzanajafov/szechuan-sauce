import { apiClient } from '../../../server/api-client.ts'

export const dynamic = 'force-dynamic'

export async function GET(): Promise<Response> {
  const { status } = await apiClient().send('GET', '/health')
  return Response.json({ api: status === 200 ? 'up' : 'down' }, { status: status === 200 ? 200 : 503 })
}
