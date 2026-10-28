import { describe, expect, it } from 'vitest'
import { readPort } from '../src/config.ts'

describe('readPort', () => {
  it.each([
    { env: {}, expected: 3150 },
    { env: { PORT: '' }, expected: 3150 },
    { env: { PORT: '8080' }, expected: 8080 },
  ])('reads $env as $expected', ({ env, expected }) => {
    expect(readPort(env, 'PORT', 3150)).toBe(expected)
  })

  it.each(['0', '65536', '80.5', 'http', '-1', '0x1F90', '1e3', '0b1010000', ' 8080 '])('rejects "%s"', (raw) => {
    expect(() => readPort({ PORT: raw }, 'PORT', 3150)).toThrow(`PORT must be a port number between 1 and 65535, got "${raw}"`)
  })
})
