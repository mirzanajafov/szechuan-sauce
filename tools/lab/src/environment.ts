import { availableParallelism } from 'node:os'
import { fields } from '@szechuan/contracts'
import { type Host, run } from './host.ts'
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

async function processorStateLimit(setting: string): Promise<number> {
  const query = await run('powercfg', ['/qh', 'SCHEME_CURRENT', 'SUB_PROCESSOR', setting])
  const match = /Current AC Power Setting Index: 0x([0-9a-f]+)/i.exec(query)
  if (!match?.[1]) throw new Error(`powercfg printed no AC value for ${setting}: ${query}`)
  return Number.parseInt(match[1], 16)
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
    maxProcessorState: await processorStateLimit('PROCTHROTTLEMAX'),
    maxProcessorStateClass1: await processorStateLimit('PROCTHROTTLEMAX1'),
  }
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
