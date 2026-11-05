import { describe, expect, it } from 'vitest'
import { dockerTime, pipeOf } from '../src/engine.ts'

describe("the fault injector's line to Docker", () => {
  it("takes the named pipe from Docker Desktop's context, and refuses any other endpoint", () => {
    expect(pipeOf('npipe:////./pipe/dockerDesktopLinuxEngine')).toBe('\\\\.\\pipe\\dockerDesktopLinuxEngine')
    expect(() => pipeOf('unix:///var/run/docker.sock')).toThrow('through a named pipe')
  })

  it("reads Docker's times to the fraction of a millisecond, and refuses anything else", () => {
    const second = Date.UTC(2026, 10, 5, 13, 7, 15)

    expect(dockerTime('2026-11-05T13:07:15.959123456Z') - second).toBeCloseTo(959.123456, 3)
    expect(dockerTime('2026-11-05T13:07:15Z')).toBe(second)
    expect(() => dockerTime('yesterday')).toThrow('Docker gave yesterday as a time')
  })
})
