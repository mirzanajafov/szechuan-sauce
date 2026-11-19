import Link from 'next/link'
import { liveFeed } from '../server/live-feed.ts'
import { Demo } from './demo.tsx'

export const dynamic = 'force-dynamic'

export default async function DemoPage() {
  return (
    <main>
      <h1>Szechuan</h1>
      <p>
        A drop of 1,000 packets, with everyone pressing buy in the same second. Pick how the stock is taken, start a drop, and watch whether anything sells
        twice.
      </p>
      <Demo initial={await liveFeed().view()} />
      <p>
        <Link href="/results">What the lab measured</Link>, for every approach, on my laptop.
      </p>
      <p className="muted">
        One drop runs at a time, a new one can start 10 minutes after the last one started, and each address can start one every 30 minutes. Every drop ends on
        its own 2 minutes after selling starts.
      </p>
      <p className="muted">
        Simulated buyers join every drop next to you. With the waiting room on, their proof of work is simulated as a delay drawn the way a phone takes to solve
        it, while their line, tickets, admission rate and purchase checks are the real ones.
      </p>
    </main>
  )
}
