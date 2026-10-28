import { describe, expect, it } from 'vitest'
import { readPort } from '../src/config.ts'

describe('a port from the environment', () => {
  it.each([{}, { PORT: '' }])('falls back to the default when %o', (env) => {
    expect(readPort(env, 'PORT', 3150)).toBe(3150)
  })

  it('reads a plain number', () => {
    expect(readPort({ PORT: '8080' }, 'PORT', 3150)).toBe(8080)
  })

  it.each(['0', '65536', '80.5', 'http', '-1', '0x1F90', '1e3', '0b1010000', ' 8080 '])('rejects "%s"', (raw) => {
    expect(() => readPort({ PORT: raw }, 'PORT', 3150)).toThrow(`PORT must be a port number between 1 and 65535, got "${raw}"`)
  })
})
