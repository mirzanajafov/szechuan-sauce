import { subPuzzles } from '@szechuan/pow'
import { describe, expect, it } from 'vitest'
import { type Run, samplesText } from '../src/app/pow/samples.ts'

const aRun = (run: Partial<Run>): Run => ({ device: 'Pixel 7, 8 cores', difficulty: 14, asked: 100, status: { name: 'complete' }, results: [], ...run })
const csvOf = (text: string) => {
  const lines = text.split('\n')
  return lines.slice(lines.indexOf('ms,hashes') + 1)
}

describe("the /pow page's samples", () => {
  it('label the device and the run, then hand over every solve as CSV, one a line, so a phone run is copied rather than read off a screen', () => {
    const results = [
      { ms: 812.04, hashes: 131_072 },
      { ms: 1500, hashes: 262_144 },
    ]

    expect(samplesText(aRun({ asked: 2, results }))).toBe(
      [
        'device: Pixel 7, 8 cores',
        `run: 14 bits, ${String(subPuzzles)} sub-puzzles a challenge, 2 of 2 solved, complete`,
        'ms,hashes',
        '812.0,131072',
        '1500.0,262144',
      ].join('\n'),
    )
  })

  it('name an unknown device rather than leave the first line empty', () => {
    expect(samplesText(aRun({ device: '' })).split('\n')[0]).toBe('device: unknown device')
  })

  it("keep a user agent's commas and parentheses on the device line, ahead of the CSV", () => {
    const device = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36, 8 cores'
    const text = samplesText(aRun({ device, results: [{ ms: 900, hashes: 100_000 }] }))

    expect(text.split('\n')[0]).toBe(`device: ${device}`)
    expect(csvOf(text)).toEqual(['900.0,100000'])
  })

  it('say a run that has solved nothing yet is still running, with no solves under the header', () => {
    const text = samplesText(aRun({ status: { name: 'running' } }))

    expect(text.split('\n')[1]).toBe(`run: 14 bits, ${String(subPuzzles)} sub-puzzles a challenge, 0 of 100 solved, still running`)
    expect(csvOf(text)).toEqual([])
  })

  it('say how a failed run ended, on one line, and how many it solved before', () => {
    const results = [
      { ms: 700, hashes: 90_000 },
      { ms: 800, hashes: 110_000 },
    ]
    const text = samplesText(aRun({ status: { name: 'failed', reason: 'Error: the worker\nstopped' }, results }))

    expect(text.split('\n')[1]).toBe(`run: 14 bits, ${String(subPuzzles)} sub-puzzles a challenge, 2 of 100 solved, failed: Error: the worker stopped`)
    expect(csvOf(text)).toEqual(['700.0,90000', '800.0,110000'])
  })

  it('round each time to 0.1 ms, so a solve under 0.05 ms reads 0.0', () => {
    const results = [0.04, 0.06, 812.04].map((ms) => ({ ms, hashes: 1 }))

    expect(csvOf(samplesText(aRun({ results })))).toEqual(['0.0,1', '0.1,1', '812.0,1'])
  })
})
