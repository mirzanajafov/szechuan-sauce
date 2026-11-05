import { describe, expect, it } from 'vitest'
import { pipeOf } from '../src/engine.ts'

describe("the fault injector's line to Docker", () => {
  it("takes the named pipe from Docker Desktop's context, and refuses any other endpoint", () => {
    expect(pipeOf('npipe:////./pipe/dockerDesktopLinuxEngine')).toBe('\\\\.\\pipe\\dockerDesktopLinuxEngine')
    expect(() => pipeOf('unix:///var/run/docker.sock')).toThrow('through a named pipe')
  })
})
