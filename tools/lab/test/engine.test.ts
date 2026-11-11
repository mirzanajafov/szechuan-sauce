import { describe, expect, it } from 'vitest'
import { demultiplexed, pipeOf } from '../src/engine.ts'

describe("the fault injector's line to Docker", () => {
  it("takes the named pipe from Docker Desktop's context, and refuses any other endpoint", () => {
    expect(pipeOf('npipe:////./pipe/dockerDesktopLinuxEngine')).toBe('\\\\.\\pipe\\dockerDesktopLinuxEngine')
    expect(() => pipeOf('unix:///var/run/docker.sock')).toThrow('through a named pipe')
  })

  it("reads a container's log from Docker's multiplexed stream frame by frame, standard output and error in the order they came", () => {
    const frame = (stream: number, text: string) => {
      const payload = Buffer.from(text)
      const header = Buffer.alloc(8)
      header.writeUInt8(stream, 0)
      header.writeUInt32BE(payload.length, 4)
      return Buffer.concat([header, payload])
    }
    const log = Buffer.concat([
      frame(1, 'Reading RDB base file on AOF loading...\n'),
      frame(2, '# !!! Warning: short read while loading the AOF file appendonly.aof.1.incr.aof!!!\n'),
      frame(1, 'Ready to accept connections tcp\n'),
    ])

    expect(demultiplexed(log)).toBe(
      'Reading RDB base file on AOF loading...\n# !!! Warning: short read while loading the AOF file appendonly.aof.1.incr.aof!!!\nReady to accept connections tcp\n',
    )
    expect(demultiplexed(Buffer.alloc(0))).toBe('')
  })
})
