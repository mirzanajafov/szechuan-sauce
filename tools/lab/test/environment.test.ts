import { describe, expect, it } from 'vitest'
import { machineFrom, parseActivePlan, parseCpuSets, parsePowerSetting, type SettledCommands } from '../src/environment.ts'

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
    expect(() => parsePowerSetting('    Current DC Power Setting Index: 0x00000002\n')).toThrow('powercfg printed no AC value')
  })

  it('names the active plan under the overlay', () => {
    expect(parseActivePlan('Power Scheme GUID: 381b4222-f694-41f0-9685-ff5bb260df2e  (Balanced)\r\n')).toBe('Balanced')
    expect(() => parseActivePlan('')).toThrow('powercfg printed no active plan')
  })
})

describe('the machine read next to the floors', () => {
  const settingOutput = (ac: number, dc: number) =>
    `    Current AC Power Setting Index: 0x${ac.toString(16).padStart(8, '0')}\n    Current DC Power Setting Index: 0x${dc.toString(16).padStart(8, '0')}\n`
  const printed = (value: string): PromiseFulfilledResult<string> => ({ status: 'fulfilled', value })
  const failed = (message: string): PromiseRejectedResult => ({ status: 'rejected', reason: new Error(message) })
  const parts = {
    pluggedIn: { value: true },
    drives: {
      value: [
        { drive: 'C:', freeBytes: 13_139_718_144, sizeBytes: 208_495_702_016 },
        { drive: 'D:', freeBytes: 104_415_997_952, sizeBytes: 302_394_634_240 },
      ],
    },
    disks: { value: [{ model: 'PM9A1 NVMe Samsung 512GB', firmware: '36310229' }] },
    windowsBuild: { value: '26300.10251' },
    bios: { value: '1.40.0' },
    bootedAt: { value: '2026-12-10T21:14:41.5114150Z' },
    lastBoot: { value: { at: '2026-12-10T21:14:45.0627181Z', bootType: 0 } },
    lastResume: { value: '2026-10-16T06:01:56.9888776Z' },
    lastStandbyExit: { value: '2026-10-16T06:01:54.9152590Z' },
    hibernation: { value: { hiberbootEnabled: 1, hibernateEnabled: null, hibernateEnabledDefault: 1 } },
  }
  const commands = (changed: Record<string, unknown> = {}, more: Partial<SettledCommands> = {}): SettledCommands => ({
    script: printed(JSON.stringify({ ...parts, ...changed })),
    plan: printed('Power Scheme GUID: 381b4222-f694-41f0-9685-ff5bb260df2e  (Balanced)\r\n'),
    diskPower: [
      ['pcieLinkStatePowerManagement', printed(aspmQuery)],
      ['nvmePrimaryIdleTimeoutMs', printed(settingOutput(200, 100))],
    ],
    ...more,
  })
  const scriptParts = { pluggedIn: null, drives: null, disks: null, windowsBuild: null, bios: null, bootedAt: null, lastBoot: null }

  it('reads every part, with times in UTC, the hibernation registry as it stands and the power settings on AC and on battery', () => {
    expect(machineFrom(commands())).toEqual({
      pluggedIn: true,
      drives: parts.drives.value,
      disks: parts.disks.value,
      windowsBuild: '26300.10251',
      bios: '1.40.0',
      bootedAt: '2026-12-10T21:14:41.511Z',
      lastBoot: { at: '2026-12-10T21:14:45.062Z', bootType: 0 },
      lastResume: '2026-10-16T06:01:56.988Z',
      lastStandbyExit: '2026-10-16T06:01:54.915Z',
      hibernation: { hiberbootEnabled: 1, hibernateEnabled: null, hibernateEnabledDefault: 1 },
      powerPlan: 'Balanced',
      diskPower: { pcieLinkStatePowerManagement: { ac: 2, dc: 1 }, nvmePrimaryIdleTimeoutMs: { ac: 200, dc: 100 } },
      unread: [],
    })
  })

  it('records a part that failed as null with its error and keeps every other part, so the read never costs a session', () => {
    const machine = machineFrom(
      commands(
        {
          lastResume: { error: 'No events were found that match the specified selection criteria.' },
          disks: { error: 'Invalid class ' },
          bootedAt: { value: 'yesterday' },
          hibernation: { value: { hiberbootEnabled: 1, hibernateEnabledDefault: 1 } },
        },
        {
          plan: failed('powercfg failed with SIGTERM: no exit within 30000 ms'),
          diskPower: [
            ['pcieLinkStatePowerManagement', printed(aspmQuery)],
            ['nvmePrimaryIdleTimeoutMs', printed('    Current DC Power Setting Index: 0x00000064\n')],
          ],
        },
      ),
    )
    expect(machine).toMatchObject({
      lastResume: null,
      disks: null,
      bootedAt: null,
      hibernation: null,
      powerPlan: null,
      drives: parts.drives.value,
      bios: '1.40.0',
    })
    expect(machine.diskPower).toEqual({ pcieLinkStatePowerManagement: { ac: 2, dc: 1 }, nvmePrimaryIdleTimeoutMs: null })
    expect(machine.unread).toEqual([
      { part: 'disks', error: 'Invalid class ' },
      { part: 'bootedAt', error: 'no time at value' },
      { part: 'lastResume', error: 'No events were found that match the specified selection criteria.' },
      { part: 'hibernation', error: 'no number or null at value.hibernateEnabled' },
      { part: 'powerPlan', error: 'powercfg failed with SIGTERM: no exit within 30000 ms' },
      { part: 'diskPower.nvmePrimaryIdleTimeoutMs', error: 'powercfg printed no AC value:     Current DC Power Setting Index: 0x00000064\n' },
    ])
  })

  it('keeps a drive with its letter when a number is missing, drops only an entry without one, and keeps an empty list as empty', () => {
    const machine = machineFrom(
      commands({
        drives: { value: [{ drive: 'C:', freeBytes: null, sizeBytes: 1 }, { freeBytes: 1, sizeBytes: 1 }, parts.drives.value[1]] },
        disks: { value: [] },
      }),
    )
    expect(machine.drives).toEqual([{ drive: 'C:', freeBytes: null, sizeBytes: 1 }, null, parts.drives.value[1]])
    expect(machine.disks).toEqual([])
    expect(machine.unread).toEqual([
      { part: 'drives.0.freeBytes', error: 'no number at freeBytes' },
      { part: 'drives.1', error: 'no string at drive' },
    ])
  })

  it('records a failed script once, with every part it reads as null, and still reads the power plan', () => {
    for (const script of [failed('the machine script failed with 1: Access denied'), printed('WARNING: something\r\n')]) {
      const machine = machineFrom(commands({}, { script }))
      expect(machine).toMatchObject({ ...scriptParts, hibernation: null, powerPlan: 'Balanced' })
      expect(machine.unread).toHaveLength(1)
      expect(machine.unread[0]?.part).toBe('script')
    }
    expect(machineFrom(commands({}, { script: printed('null') })).unread).toEqual([{ part: 'script', error: 'the script printed JSON that is not an object' }])
  })
})
