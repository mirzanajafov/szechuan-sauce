import { subPuzzles } from '@szechuan/pow'
import type { Metadata } from 'next'
import { Bench } from './bench.tsx'
import { countOf, difficultyOf } from './difficulty.ts'

export const metadata: Metadata = { title: 'Proof of work' }

export default async function PowPage({ searchParams }: { searchParams: Promise<{ bits?: string | string[]; n?: string | string[] }> }) {
  const { bits, n } = await searchParams
  const difficulty = difficultyOf(bits)
  const count = countOf(n)
  return (
    <main>
      <h1>Proof of work</h1>
      <p>
        Before joining the line, a phone solves {subPuzzles} puzzles: for each, a number whose SHA-256 hash starts with {difficulty} zero bits. This page solves{' '}
        {count} such challenges here, in a background thread, and reports how long it took.
      </p>
      <Bench difficulty={difficulty} count={count} />
    </main>
  )
}
