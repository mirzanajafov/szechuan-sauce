import { describe, expect, it } from 'vitest'
import { parseActivePlan, parseCpuSets, parseMachine, parsePowerSetting } from '../src/environment.ts'

describe("Windows' CPU sets", () => {
  it('read each logical processor with its group, the core it sits on and its efficiency class, so two threads of one core show as one core', () => {
    expect(parseCpuSets('0 0 0 1\r\n1 0 0 1\r\n8 0 8 0\r\n\r\n')).toEqual([
      { processor: 0, group: 0, core: 0, efficiencyClass: 1 },
      { processor: 1, group: 0, core: 0, efficiencyClass: 1 },
      { processor: 8, group: 0, core: 8, efficiencyClass: 0 },
    ])
  })

  it('refuse a line that is not four numbers', () => {
    expect(() => parseCpuSets('0 0 0\n')).toThrow('cannot read a CPU set from "0 0 0"')
    expect(() => parseCpuSets('0 0 0 1 7\n')).toThrow('cannot read a CPU set')
    expect(() => parseCpuSets('0 0 x 1\n')).toThrow('cannot read a CPU set')
  })
})

const aspmQuery = `Power Scheme GUID: 381b4222-f694-41f0-9685-ff5bb260df2e  (Balanced)
  GUID Alias: SCHEME_BALANCED
  Subgroup GUID: 501a4d13-42af-4429-9fd1-a8218c268e20  (PCI Express)
    GUID Alias: SUB_PCIEXPRESS
    Power Setting GUID: ee12f906-d277-404b-b6da-e5fa1a576df5  (Link State Power Management)
      GUID Alias: ASPM
      Possible Setting Index: 002
      Possible Setting Friendly Name: Maximum power savings
    Current AC Power Setting Index: 0x00000002
    Current DC Power Setting Index: 0x00000001
`

describe('the power plan', () => {
  it('reads a setting on AC and on battery from its hexadecimal indexes', () => {
    expect(parsePowerSetting(aspmQuery)).toEqual({ ac: 2, dc: 1 })
    expect(parsePowerSetting('    Current AC Power Setting Index: 0x000000c8\r\n    Current DC Power Setting Index: 0x00000064\r\n')).toEqual({
      ac: 200,
      dc: 100,
    })
  })

  it('refuses a setting without both values', () => {
    expect(() => parsePowerSetting('    Current AC Power Setting Index: 0x00000002\n')).toThrow('powercfg printed no DC value')
  })

  it('names the active plan under the overlay', () => {
    expect(parseActivePlan('Power Scheme GUID: 381b4222-f694-41f0-9685-ff5bb260df2e  (Balanced)\r\n')).toBe('Balanced')
    expect(() => parseActivePlan('')).toThrow('powercfg printed no active plan')
  })
})

describe("the machine's drives, disks and versions", () => {
  const machine = {
    drives: [
      { drive: 'C:', freeBytes: 13_139_718_144, sizeBytes: 208_495_702_016 },
      { drive: 'D:', freeBytes: 104_415_997_952, sizeBytes: 302_394_634_240 },
    ],
    disks: [{ model: 'PM9A1 NVMe Samsung 512GB', firmware: '36310229' }],
    windowsBuild: '26300.10251',
    bootedAt: '2026-12-10T21:14:41.5114150Z',
    bios: '1.40.0',
  }

  it('reads the free space of every fixed drive, each disk with its firmware, the build, the last boot in UTC and the BIOS', () => {
    expect(parseMachine(JSON.stringify(machine))).toEqual({ ...machine, bootedAt: '2026-12-10T21:14:41.511Z' })
  })

  it('refuses a reading it cannot trust', () => {
    expect(() => parseMachine(JSON.stringify({ ...machine, drives: [{ drive: 'C:', freeBytes: null, sizeBytes: 1 }] }))).toThrow('cannot read the machine')
    expect(() => parseMachine(JSON.stringify({ ...machine, disks: { model: 'one', firmware: 'x' } }))).toThrow('cannot read the machine')
    expect(() => parseMachine(JSON.stringify({ ...machine, bootedAt: 'yesterday' }))).toThrow('cannot read the machine')
  })
})
