import { availableParallelism } from 'node:os'
import { fields } from '@szechuan/contracts'
import { type Host, run } from './host.ts'
import { booleanIn, listIn, numberIn, numberOrNullIn, objectIn, stringIn } from './json.ts'
import { repo } from './repo.ts'

const powerModes: Record<string, string> = {
  'ded574b5-45a0-4f42-8737-46345c09c238': 'best performance',
  '00000000-0000-0000-0000-000000000000': 'balanced',
  '961cc777-2547-4f9d-8174-7d86181b8a7a': 'best power efficiency',
}

export interface DockerInfo {
  cpus: number
  memoryBytes: number
  kernel: string
  version: string
  system: string
}

export interface Environment {
  commit: string
  docker: DockerInfo
  images: Record<string, string>
}

export interface BusyProcess {
  name: string
  pid: number
  percentOfMachine: number
}

export interface WindowsEnvironment {
  cpu: string
  logicalProcessors: number
  pluggedIn: boolean
  powerMode: string
  maxProcessorState: number
  maxProcessorStateClass1: number
}

export type LaptopEnvironment = Environment & WindowsEnvironment

export async function committedCode(): Promise<string> {
  const changed = await run('git', ['-C', repo, 'status', '--porcelain', '--', '.', ':(exclude)bench'])
  if (changed.trim() !== '') throw new Error(`a lab run records the commit it measured, so commit these first:\n${changed}`)
  return (await run('git', ['-C', repo, 'rev-parse', 'HEAD'])).trim()
}

export async function dockerInfo(host: Host): Promise<DockerInfo> {
  const info = await host.docker(['info', '--format', '{{.NCPU}}|{{.MemTotal}}|{{.KernelVersion}}|{{.ServerVersion}}|{{.OperatingSystem}}'])
  const [cpus = '', memoryBytes = '', kernel = '', version = '', system = ''] = info.trim().split('|')
  const docker = { cpus: Number(cpus), memoryBytes: Number(memoryBytes), kernel, version, system }
  if (!(docker.cpus > 0 && docker.memoryBytes > 0)) throw new Error(`cannot read docker info: ${info}`)
  return docker
}

export async function imageIds(host: Host, images: readonly string[]): Promise<Record<string, string>> {
  const ids = (await host.docker(['image', 'inspect', '--format', '{{.Id}}', ...images])).trim().split('\n')
  return Object.fromEntries(images.map((image, index) => [image, ids[index] ?? '']))
}

export interface OnAcAndBattery {
  ac: number
  dc: number
}

export function parsePowerSetting(query: string): OnAcAndBattery {
  const index = (power: 'AC' | 'DC') => {
    const match = new RegExp(`Current ${power} Power Setting Index: 0x([0-9a-f]+)`, 'i').exec(query)
    if (!match?.[1]) throw new Error(`powercfg printed no ${power} value: ${query}`)
    return Number.parseInt(match[1], 16)
  }
  return { ac: index('AC'), dc: index('DC') }
}

async function powerSetting(subgroup: string, setting: string): Promise<OnAcAndBattery> {
  return parsePowerSetting(await run('powercfg', ['/qh', 'SCHEME_CURRENT', subgroup, setting]))
}

export async function windowsEnvironment(): Promise<WindowsEnvironment> {
  const script =
    "[pscustomobject]@{ cpu = (Get-CimInstance Win32_Processor).Name; pluggedIn = (Get-CimInstance -Namespace root\\wmi -ClassName BatteryStatus).PowerOnline; overlay = (Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Power\\User\\PowerSchemes').ActiveOverlayAcPowerScheme } | ConvertTo-Json -Compress"
  const output = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', script])
  const parsed: unknown = JSON.parse(output)
  const { cpu, pluggedIn, overlay } = fields(parsed) ?? {}
  if (typeof cpu !== 'string' || typeof pluggedIn !== 'boolean' || typeof overlay !== 'string')
    throw new Error(`cannot read the Windows environment: ${output}`)
  return {
    cpu,
    logicalProcessors: availableParallelism(),
    pluggedIn,
    powerMode: powerModes[overlay] ?? overlay,
    maxProcessorState: (await powerSetting('SUB_PROCESSOR', 'PROCTHROTTLEMAX')).ac,
    maxProcessorStateClass1: (await powerSetting('SUB_PROCESSOR', 'PROCTHROTTLEMAX1')).ac,
  }
}

export interface Drive {
  drive: string
  freeBytes: number | null
  sizeBytes: number | null
}

export interface Disk {
  model: string
  firmware: string
}

export interface LastBoot {
  at: string
  bootType: number
}

export interface HibernationRegistry {
  hiberbootEnabled: number | null
  hibernateEnabled: number | null
  hibernateEnabledDefault: number | null
}

export interface Unread {
  part: string
  error: string
}

export interface MachineState {
  pluggedIn: boolean | null
  drives: (Drive | null)[] | null
  disks: (Disk | null)[] | null
  windowsBuild: string | null
  bios: string | null
  bootedAt: string | null
  lastBoot: LastBoot | null
  lastResume: string | null
  lastStandbyExit: string | null
  hibernation: HibernationRegistry | null
  powerPlan: string | null
  diskPower: Record<string, OnAcAndBattery | null>
  unread: Unread[]
}

const diskPowerSettings = [
  ['pcieLinkStatePowerManagement', 'SUB_PCIEXPRESS', 'ASPM'],
  ['diskMaxPowerPercent', 'SUB_DISK', 'DISKMAXPOWER'],
  ['turnOffDiskAfterSeconds', 'SUB_DISK', 'DISKIDLE'],
  ['nvmePrimaryIdleTimeoutMs', 'SUB_DISK', 'NVMEPRIMARYIDLETIMEOUT'],
  ['nvmePrimaryLatencyToleranceMs', 'SUB_DISK', 'fc95af4d-40e7-4b6d-835a-56d131dbc80e'],
  ['nvmeSecondaryIdleTimeoutMs', 'SUB_DISK', 'd3d55efd-c1ff-424e-9dc3-441be7833010'],
  ['nvmeSecondaryLatencyToleranceMs', 'SUB_DISK', 'dbc9e238-6de9-49e3-92cd-8c2b4946b472'],
  ['nvmeNoppme', 'SUB_DISK', 'DISKNVMENOPPME'],
] as const

const machineScript = String.raw`$ErrorActionPreference = 'Stop'
function Read-Part([scriptblock] $read) { try { @{ value = & $read } } catch { @{ error = "$_" } } }
function Get-LatestEvent([string] $provider, [int] $id) { Get-WinEvent -MaxEvents 1 -FilterHashtable @{ LogName = 'System'; ProviderName = $provider; Id = $id } }
function Get-Utc([datetime] $time) { $time.ToUniversalTime().ToString('o') }
[pscustomobject]@{
  pluggedIn = Read-Part { (Get-CimInstance -Namespace root\wmi -ClassName BatteryStatus | Select-Object -First 1).PowerOnline }
  drives = Read-Part { ,@(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object { [pscustomobject]@{ drive = $_.DeviceID; freeBytes = $_.FreeSpace; sizeBytes = $_.Size } }) }
  disks = Read-Part { ,@(Get-CimInstance Win32_DiskDrive | ForEach-Object { [pscustomobject]@{ model = $_.Model; firmware = $_.FirmwareRevision } }) }
  windowsBuild = Read-Part { $version = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'; "$($version.CurrentBuild).$($version.UBR)" }
  bios = Read-Part { (Get-CimInstance Win32_BIOS).SMBIOSBIOSVersion }
  bootedAt = Read-Part { Get-Utc (Get-CimInstance Win32_OperatingSystem).LastBootUpTime }
  lastBoot = Read-Part { $boot = Get-LatestEvent 'Microsoft-Windows-Kernel-Boot' 27; [pscustomobject]@{ at = Get-Utc $boot.TimeCreated; bootType = $boot.Properties[0].Value } }
  lastResume = Read-Part { Get-Utc (Get-LatestEvent 'Microsoft-Windows-Power-Troubleshooter' 1).TimeCreated }
  lastStandbyExit = Read-Part { Get-Utc (Get-LatestEvent 'Microsoft-Windows-Kernel-Power' 507).TimeCreated }
  hibernation = Read-Part { $power = Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Power'; [pscustomobject]@{ hiberbootEnabled = (Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Power').HiberbootEnabled; hibernateEnabled = $power.HibernateEnabled; hibernateEnabledDefault = $power.HibernateEnabledDefault } }
} | ConvertTo-Json -Compress -Depth 5`

export function parseActivePlan(output: string): string {
  const name = /\(([^)]+)\)\s*$/.exec(output.trim())?.[1]
  if (name === undefined) throw new Error(`powercfg printed no active plan: ${output}`)
  return name
}

export interface SettledCommands {
  script: PromiseSettledResult<string>
  plan: PromiseSettledResult<string>
  diskPower: readonly (readonly [string, PromiseSettledResult<string>])[]
}

function printedBy(command: PromiseSettledResult<string>): string {
  if (command.status === 'rejected') throw command.reason
  return command.value
}

function utcTime(value: unknown, ...path: string[]): string {
  const at = new Date(stringIn(value, ...path))
  if (Number.isNaN(at.getTime())) throw new Error(`no time at ${path.join('.')}`)
  return at.toISOString()
}

export function machineFrom({ script, plan, diskPower }: SettledCommands): MachineState {
  const unread: Unread[] = []
  const tryRead = <T>(part: string, value: () => T): T | null => {
    try {
      return value()
    } catch (error) {
      unread.push({ part, error: error instanceof Error ? error.message : String(error) })
      return null
    }
  }
  const parts = tryRead('script', () => {
    const printed: unknown = JSON.parse(printedBy(script))
    const found = fields(printed)
    if (!found) throw new Error('the script printed JSON that is not an object')
    return found
  })
  const fromScript = <T>(part: string, value: (found: Record<string, unknown>) => T): T | null =>
    parts === null
      ? null
      : tryRead(part, () => {
          const found = objectIn(parts, part)
          if (typeof found.error === 'string') throw new Error(found.error)
          return value(found)
        })
  const listOf = <T>(part: string, entry: (value: unknown, at: string) => T) =>
    fromScript(part, (found) =>
      listIn(found, 'value').map((value, index) => {
        const at = `${part}.${String(index)}`
        return tryRead(at, () => entry(value, at))
      }),
    )
  return {
    pluggedIn: fromScript('pluggedIn', (found) => booleanIn(found, 'value')),
    drives: listOf('drives', (drive, at) => ({
      drive: stringIn(drive, 'drive'),
      freeBytes: tryRead(`${at}.freeBytes`, () => numberIn(drive, 'freeBytes')),
      sizeBytes: tryRead(`${at}.sizeBytes`, () => numberIn(drive, 'sizeBytes')),
    })),
    disks: listOf('disks', (disk) => ({ model: stringIn(disk, 'model'), firmware: stringIn(disk, 'firmware') })),
    windowsBuild: fromScript('windowsBuild', (found) => stringIn(found, 'value')),
    bios: fromScript('bios', (found) => stringIn(found, 'value')),
    bootedAt: fromScript('bootedAt', (found) => utcTime(found, 'value')),
    lastBoot: fromScript('lastBoot', (found) => ({ at: utcTime(found, 'value', 'at'), bootType: numberIn(found, 'value', 'bootType') })),
    lastResume: fromScript('lastResume', (found) => utcTime(found, 'value')),
    lastStandbyExit: fromScript('lastStandbyExit', (found) => utcTime(found, 'value')),
    hibernation: fromScript('hibernation', (found) => ({
      hiberbootEnabled: numberOrNullIn(found, 'value', 'hiberbootEnabled'),
      hibernateEnabled: numberOrNullIn(found, 'value', 'hibernateEnabled'),
      hibernateEnabledDefault: numberOrNullIn(found, 'value', 'hibernateEnabledDefault'),
    })),
    powerPlan: tryRead('powerPlan', () => parseActivePlan(printedBy(plan))),
    diskPower: Object.fromEntries(diskPower.map(([name, command]) => [name, tryRead(`diskPower.${name}`, () => parsePowerSetting(printedBy(command)))])),
    unread,
  }
}

const machineReadTimeoutMs = 30_000

function settled(command: Promise<string>): Promise<PromiseSettledResult<string>> {
  return command.then(
    (value): PromiseFulfilledResult<string> => ({ status: 'fulfilled', value }),
    (reason: unknown): PromiseRejectedResult => ({ status: 'rejected', reason }),
  )
}

export async function machineState(): Promise<MachineState> {
  const powercfg = (args: readonly string[]) => settled(run('powercfg', args, { timeoutMs: machineReadTimeoutMs }))
  const [script, plan, diskPower] = await Promise.all([
    settled(run('powershell', ['-NoProfile', '-NonInteractive', '-Command', machineScript], { timeoutMs: machineReadTimeoutMs, name: 'the machine script' })),
    powercfg(['/getactivescheme']),
    Promise.all(diskPowerSettings.map(async ([name, subgroup, setting]) => [name, await powercfg(['/qh', 'SCHEME_CURRENT', subgroup, setting])] as const)),
  ])
  return machineFrom({ script, plan, diskPower })
}

export interface CpuSet {
  processor: number
  group: number
  core: number
  efficiencyClass: number
}

const cpuSetsScript = `Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CpuSets {
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetSystemCpuSetInformation(IntPtr information, int bufferLength, out int returnedLength, IntPtr process, int flags);
  public static string Describe() {
    int length;
    GetSystemCpuSetInformation(IntPtr.Zero, 0, out length, IntPtr.Zero, 0);
    IntPtr buffer = Marshal.AllocHGlobal(length);
    try {
      if (!GetSystemCpuSetInformation(buffer, length, out length, IntPtr.Zero, 0)) throw new System.ComponentModel.Win32Exception();
      var lines = new System.Text.StringBuilder();
      for (int offset = 0; offset < length; offset += Marshal.ReadInt32(buffer, offset)) {
        lines.AppendFormat("{0} {1} {2} {3}\\n", Marshal.ReadByte(buffer, offset + 14), Marshal.ReadInt16(buffer, offset + 12), Marshal.ReadByte(buffer, offset + 15), Marshal.ReadByte(buffer, offset + 18));
      }
      return lines.ToString();
    } finally {
      Marshal.FreeHGlobal(buffer);
    }
  }
}
'@
[CpuSets]::Describe()`

export function parseCpuSets(output: string): CpuSet[] {
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [processor, group, core, efficiencyClass, ...rest] = line.split(/\s+/).map(Number)
      if (
        processor === undefined ||
        group === undefined ||
        core === undefined ||
        efficiencyClass === undefined ||
        rest.length > 0 ||
        [processor, group, core, efficiencyClass].some(Number.isNaN)
      )
        throw new Error(`cannot read a CPU set from "${line}"`)
      return { processor, group, core, efficiencyClass }
    })
}

export async function cpuSets(): Promise<CpuSet[]> {
  const encoded = Buffer.from(cpuSetsScript, 'utf16le').toString('base64')
  return parseCpuSets(await run('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded]))
}

export async function runningWslDistros(): Promise<string[]> {
  const output = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', "$env:WSL_UTF8 = '1'; wsl.exe --list --running --quiet"])
  return output
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
}

export async function windowsProcesses(): Promise<BusyProcess[]> {
  const processors = String(availableParallelism())
  const script = [
    "$samples = (Get-Counter '\\Process(*)\\% Processor Time', '\\Process(*)\\ID Process' -SampleInterval 10 -MaxSamples 1).CounterSamples",
    '$ids = @{}',
    "$samples | Where-Object { $_.Path -like '*\\id process' } | ForEach-Object { $ids[($_.Path -split '\\\\')[-2]] = [int]$_.CookedValue }",
    `ConvertTo-Json -Compress -InputObject @($samples | Where-Object { $_.Path -like '*\\% processor time' -and $_.InstanceName -notin @('_total', 'idle') -and $_.CookedValue -gt 0 } | ForEach-Object { [pscustomobject]@{ name = $_.InstanceName; pid = $ids[($_.Path -split '\\\\')[-2]]; percentOfMachine = [math]::Round($_.CookedValue / ${processors}, 1) } })`,
  ].join('; ')
  const output = (await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', script])).trim()
  const parsed: unknown = JSON.parse(output || '[]')
  if (!Array.isArray(parsed)) throw new Error(`cannot read the busiest Windows processes: ${output}`)
  return parsed.map((entry: unknown) => {
    const { name, pid, percentOfMachine } = fields(entry) ?? {}
    if (typeof name !== 'string' || typeof pid !== 'number' || typeof percentOfMachine !== 'number')
      throw new Error(`cannot read the busiest Windows processes: ${output}`)
    return { name, pid, percentOfMachine }
  })
}
