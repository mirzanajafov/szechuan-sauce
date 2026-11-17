import type { Metadata } from 'next'
import { Bench } from './bench.tsx'
import { difficultyOf } from './difficulty.ts'

export const metadata: Metadata = { title: 'Proof of work' }

export default async function PowPage({ searchParams }: { searchParams: Promise<{ bits?: string | string[] }> }) {
  const { bits } = await searchParams
  const difficulty = difficultyOf(bits)
  return (
    <main>
      <h1>Proof of work</h1>
      <p>
        Before joining the line, a phone solves 8 puzzles: for each, a number whose SHA-256 hash starts with {difficulty} zero bits. This page solves 20 such
        challenges here, in a background thread, and reports how long it took.
      </p>
      <Bench difficulty={difficulty} />
    </main>
  )
}
