import { liveFeed } from '../../../server/live-feed.ts'
import { visitorAddress } from '../../../server/visitor-address.ts'

export const dynamic = 'force-dynamic'

export function GET(request: Request): Response {
  const stream = liveFeed().open(visitorAddress(request.headers) ?? 'unknown', request.signal)
  if (!stream) return Response.json({ outcome: 'busy', retryAfterMs: 1000 }, { status: 503, headers: { 'retry-after': '1' } })
  return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform' } })
}
