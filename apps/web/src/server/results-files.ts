import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Approach, fields, isApproach, oneOf } from '@szechuan/contracts'
import { type Run, runOf } from '../pow-samples.ts'

const faults = {
  'api-killed': true,
  'worker-killed': true,
  'postgres-slowed': true,
  'redis-restarted': true,
  'redis-killed': true,
  'redis-tail-lost': true,
  'redis-wiped': true,
} as const

const roles = { anchor: true, cell: true, 'closing anchor': true, probe: true, 'unsampled twin': true } as const

const lineOrders = { lottery: true, arrival: true } as const

const anchorMeasures = { timeToSellOutMs: true, winnersPurchaseP50Ms: true } as const

const anchorDrift = /^the anchor's (\w+) moved (-?\d+(?:\.\d+)?)% from (.+)$/

export type Fault = keyof typeof faults

export type Role = keyof typeof roles

export type LineOrder = keyof typeof lineOrders

export type AnchorMeasure = keyof typeof anchorMeasures

export interface AnchorMove {
  measure: AnchorMeasure
  percent: number
  from: string
}

export type Stop =
  { by: 'anchor' | 'closing anchor'; moves: AnchorMove[] } | { by: 'anchor' | 'closing anchor'; unusable: string } | { by: 'something else'; reason: string }

export interface Floors {
  fsyncPerSecond: number
  selectP50Ms: number
  emptyEndpointP50Ms: number
}

export interface Conditions {
  cpu: string
  logicalProcessors: number
  pluggedIn: boolean
  powerMode: string
  dockerCpus: number
  dockerMemoryGiB: number
  systemCpus: string
  clientCpus: string
  images: string[]
}

export interface RunRecord {
  role: Role
  used: boolean
  notCounted: string[]
}

export interface Expiry {
  sweepTickMs: number
  holds: number
  latenessP50Ms: number
  latenessP99Ms: number
  busyShares: number[]
}

export interface RoomRun {
  share: number
  rate: number
  earlyShare: number
  lineOrder: LineOrder
  humans: number
  joined: number
  admitted: number
  admissionP50Ms: number | null
  admissionP99Ms: number | null
  lineInversions: number | null
}

export interface FleetRun {
  addresses: number
  swarmLeadMs: number
  limits: boolean
  proofOfWork: boolean
  units: number
  holds: number
  hammerUnits: number
}

export interface DropRun {
  approach: Approach
  burst: number
  stock: number
  fault: Fault | null
  faultAtMs: number | null
  proxied: boolean
  role: Role
  used: boolean
  asExpected: boolean
  maxOversell: number
  unsold: number
  stuck: number | null
  soldOutMs: number | null
  holdP50Ms: number | null
  holdP99Ms: number | null
  soldOutAnswerP50Ms: number | null
  errorShare: number
  earlierLoserShare: number | null
  expiry?: Expiry
  room?: RoomRun
  fleet?: FleetRun
}

export interface Capacity {
  approach: Approach
  connections: number
  sustained: number | null
  ceiling: number
}

export interface CapacityProbe {
  approach: Approach
  connections: number
  offered: number
  achieved: number
  used: boolean
}

export interface Session {
  name: string
  date: string
  commit: string
  epoch: number
  traced: boolean
  stop: Stop | null
  conditions: Conditions
  floors: Floors
  runs: RunRecord[]
  drops: DropRun[]
  ladder: number[]
  capacities: Capacity[]
  capacityProbes: CapacityProbe[]
}

export interface E0Run {
  name: string
  date: string
  commit: string
  epoch: number
  passes: boolean
  noise: string[]
  plantedCaught: boolean
  generatorPasses: boolean
  pool: { vcpus: number; rate: number; lagP99Ms: number }
  walLevels: { replica: number; logical: number }
}

export interface E5Run {
  name: string
  date: string
  commit: string
  passes: boolean
  difficulty: number
  challengeHashes: number[]
  opensslPCore: number
  opensslPCoreWithoutSha: number
  opensslECore: number
  nodeOneVcpu: number
  joinsCosted: number
  coreSecondsPerJoinsCosted: number
  checkUs: number
}

export interface PhoneRun {
  name: string
  date: string
  commit: string
  model: string
  runs: Run[]
}

export interface CampaignRun {
  approach: Approach
  fault: Fault
  wrong: number
  paths: string[]
}

export interface Campaign {
  date: string
  commit: string
  runs: CampaignRun[]
  cases: Map<string, string[]>
}

export interface Results {
  e0: E0Run[]
  e1a: Session[]
  e1b: Session[]
  e1b20k: Session[]
  e3: Session[]
  e2: Session[]
  e3Room: Session[]
  e4: Session[]
  e4Early: Session[]
  e5: E5Run[]
  phones: PhoneRun[]
  e6: Session[]
  campaigns: Campaign[]
}

interface SummaryFile {
  file: string
  date: string
  name: string
}

export const caseOf = ({ approach, fault }: { approach: Approach; fault: Fault }) => `${approach} ${fault}`

class Reading {
  constructor(private readonly file: string) {}

  at(value: unknown, path: readonly string[]): unknown {
    return path.reduce<unknown>((current, key) => fields(current)?.[key], value)
  }

  fail(path: readonly string[], wanted: string): never {
    throw new Error(`${this.file} has no ${wanted} at ${path.join('.')}, so the results page can't read it`)
  }

  number(value: unknown, ...path: string[]): number {
    const found = this.at(value, path)
    return typeof found === 'number' && Number.isFinite(found) ? found : this.fail(path, 'number')
  }

  numberOrNull(value: unknown, ...path: string[]): number | null {
    return this.at(value, path) === null ? null : this.number(value, ...path)
  }

  string(value: unknown, ...path: string[]): string {
    const found = this.at(value, path)
    return typeof found === 'string' ? found : this.fail(path, 'string')
  }

  stringOrNull(value: unknown, ...path: string[]): string | null {
    return this.at(value, path) === null ? null : this.string(value, ...path)
  }

  boolean(value: unknown, ...path: string[]): boolean {
    const found = this.at(value, path)
    return typeof found === 'boolean' ? found : this.fail(path, 'boolean')
  }

  list(value: unknown, ...path: string[]): unknown[] {
    const found = this.at(value, path)
    return Array.isArray(found) ? found : this.fail(path, 'list')
  }

  listOrNone(value: unknown, ...path: string[]): unknown[] {
    const found = this.at(value, path)
    return found === undefined || found === null ? [] : this.list(value, ...path)
  }

  strings(value: unknown, ...path: string[]): string[] {
    return this.list(value, ...path).map((entry) => (typeof entry === 'string' ? entry : this.fail(path, 'list of strings')))
  }

  keys(value: unknown, ...path: string[]): string[] {
    return Object.keys(fields(this.at(value, path)) ?? this.fail(path, 'object'))
  }

  approach(value: unknown, ...path: string[]): Approach {
    const found = this.at(value, path)
    return isApproach(found) ? found : this.fail(path, 'approach')
  }

  fault(value: unknown, ...path: string[]): Fault {
    const found = this.at(value, path)
    return oneOf(faults, found) ? found : this.fail(path, 'fault')
  }

  role(value: unknown, ...path: string[]): Role {
    const found = this.at(value, path)
    return oneOf(roles, found) ? found : this.fail(path, 'role')
  }

  lineOrder(value: unknown, ...path: string[]): LineOrder {
    const found = this.at(value, path)
    return oneOf(lineOrders, found) ? found : this.fail(path, 'line order')
  }

  percentileOrNull(latencies: unknown, percentile: 'p50' | 'p99'): number | null {
    return this.number(latencies, 'count') === 0 ? null : this.number(latencies, percentile)
  }

  move(anchor: unknown, index: number): AnchorMove {
    const drift = this.string(anchor, 'drift', String(index))
    const [, measure, percent = '', from = ''] = anchorDrift.exec(drift) ?? []
    return oneOf(anchorMeasures, measure)
      ? { measure, percent: Number(percent), from }
      : this.fail(['drift', String(index)], 'anchor drift in a form the page knows')
  }
}

function filesOf(root: string, series: string): SummaryFile[] {
  const folder = join(root, series)
  return readdirSync(folder, { recursive: true, encoding: 'utf8' })
    .filter((entry) => entry.endsWith('.json'))
    .map((entry) => {
      const [date = '', name = ''] = entry.replaceAll('\\', '/').split('/')
      return { file: join(folder, entry), date, name: name.replace(/\.json$/, '') }
    })
    .sort((a, b) => `${a.date}/${a.name}`.localeCompare(`${b.date}/${b.name}`, 'en', { numeric: true }))
}

function summaryOf(file: string): unknown {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function epochOf(read: Reading, summary: unknown): number {
  return read.at(summary, ['epoch']) === undefined ? 1 : read.number(summary, 'epoch')
}

function judgedAnchorStop(read: Reading, anchor: unknown, by: 'anchor' | 'closing anchor'): Stop | undefined {
  if (anchor === null) return undefined
  const unusable = read.at(anchor, ['why'])
  if (unusable !== undefined) return { by, unusable: read.string(anchor, 'why') }
  const moves = read.list(anchor, 'drift').map((_, index) => read.move(anchor, index))
  return moves.length === 0 ? undefined : { by, moves }
}

function stopOf(read: Reading, summary: unknown): Stop | null {
  const stoppedBy = read.stringOrNull(summary, 'stoppedBy')
  if (stoppedBy === null) return null
  return (
    judgedAnchorStop(read, read.at(summary, ['anchor']), 'anchor') ??
    judgedAnchorStop(read, read.at(summary, ['closingAnchor']), 'closing anchor') ?? { by: 'something else', reason: stoppedBy }
  )
}

function runRecord(read: Reading, run: unknown): RunRecord {
  const attempts = read.list(run, 'attempts')
  const used = read.boolean(run, 'used')
  return {
    role: read.role(run, 'role'),
    used,
    notCounted: (used ? attempts.slice(0, -1) : attempts).map((attempt) => read.strings(attempt, 'problems').join(', ')),
  }
}

function expiryOf(read: Reading, attempt: unknown, sweepTickMs: number): Expiry {
  return {
    sweepTickMs,
    holds: read.number(attempt, 'expiry', 'lateness', 'count'),
    latenessP50Ms: read.number(attempt, 'expiry', 'lateness', 'p50Ms'),
    latenessP99Ms: read.number(attempt, 'expiry', 'lateness', 'p99Ms'),
    busyShares: read.keys(attempt, 'expiry', 'workers').map((worker) => read.number(attempt, 'expiry', 'workers', worker, 'busyShare')),
  }
}

function faultTimeOf(read: Reading, run: unknown): number | null {
  if (read.at(run, ['plan', 'faultAtMs']) === undefined) return null
  return read.list(run, 'plan', 'faultAtMs').length === 1 ? read.number(run, 'plan', 'faultAtMs', '0') : read.fail(['plan', 'faultAtMs'], 'single fault time')
}

function roomRun(read: Reading, run: unknown, attempt: unknown): RoomRun {
  const admission = read.at(run, ['metrics', 'room', 'arrivalToAdmission'])
  return {
    share: read.number(run, 'plan', 'admissionShare'),
    rate: read.number(attempt, 'admissionRate'),
    earlyShare: read.number(run, 'plan', 'earlyShare'),
    lineOrder: read.at(run, ['plan', 'lineOrder']) === undefined ? 'lottery' : read.lineOrder(run, 'plan', 'lineOrder'),
    humans: read.number(run, 'metrics', 'room', 'humans'),
    joined: read.number(run, 'metrics', 'room', 'joined'),
    admitted: read.number(run, 'metrics', 'room', 'admitted'),
    admissionP50Ms: read.percentileOrNull(admission, 'p50'),
    admissionP99Ms: read.percentileOrNull(admission, 'p99'),
    lineInversions: read.numberOrNull(run, 'metrics', 'room', 'lineFairness', 'pairInversionRate'),
  }
}

function fleetRun(read: Reading, run: unknown): FleetRun {
  return {
    addresses: read.number(run, 'plan', 'fleet', 'addresses'),
    swarmLeadMs: read.at(run, ['plan', 'fleet', 'swarmLeadMs']) === undefined ? 0 : read.number(run, 'plan', 'fleet', 'swarmLeadMs'),
    limits: read.boolean(run, 'plan', 'defenses', 'limits'),
    proofOfWork: read.boolean(run, 'plan', 'defenses', 'proofOfWork'),
    units: read.number(run, 'metrics', 'bots', 'orders'),
    holds: read.number(run, 'metrics', 'bots', 'holds'),
    hammerUnits: read.number(run, 'metrics', 'bots', 'byPersona', 'hammer', 'orders'),
  }
}

function dropRun(read: Reading, run: unknown): DropRun {
  const last = read.list(run, 'attempts').at(-1)
  const purchase = read.at(run, ['metrics', 'purchase'])
  const used = read.boolean(run, 'used')
  const swept = read.at(run, ['plan', 'sweepTickMs']) !== undefined
  const roomed = read.at(run, ['plan', 'admissionShare']) !== undefined
  const fleeted = read.at(run, ['plan', 'fleet']) !== undefined
  return {
    approach: read.approach(run, 'plan', 'approach'),
    burst: read.number(run, 'plan', 'burst'),
    stock: read.number(run, 'plan', 'stock'),
    fault: read.at(run, ['plan', 'fault']) === undefined ? null : read.fault(run, 'plan', 'fault'),
    faultAtMs: faultTimeOf(read, run),
    proxied: read.at(run, ['plan', 'proxied']) === true,
    role: read.role(run, 'role'),
    used,
    asExpected: read.boolean(last, 'verdictAsExpected'),
    maxOversell: read.number(last, 'verdict', 'maxOversell'),
    unsold: read.number(last, 'verdict', 'unsold'),
    stuck: read.numberOrNull(last, 'verdict', 'stuck'),
    soldOutMs: read.numberOrNull(run, 'metrics', 'timeToSellOutMs'),
    holdP50Ms: read.percentileOrNull(read.at(purchase, ['held']), 'p50'),
    holdP99Ms: read.percentileOrNull(read.at(purchase, ['held']), 'p99'),
    soldOutAnswerP50Ms: read.percentileOrNull(read.at(purchase, ['toldNo']), 'p50'),
    errorShare: read.number(run, 'metrics', 'requests', 'errorShare'),
    earlierLoserShare: read.numberOrNull(run, 'metrics', 'fairness', 'arrival', 'earlierLoserShare'),
    ...(used && swept && { expiry: expiryOf(read, last, read.number(run, 'plan', 'sweepTickMs')) }),
    ...(roomed && { room: roomRun(read, run, last) }),
    ...(fleeted && { fleet: fleetRun(read, run) }),
  }
}

function session({ file, date, name }: SummaryFile): Session {
  const read = new Reading(file)
  const summary = summaryOf(file)
  const runs = read.list(summary, 'runs')
  const ofKind = (kind: string) => runs.filter((run) => read.string(run, 'plan', 'kind') === kind)
  return {
    name,
    date,
    commit: read.string(summary, 'commit'),
    epoch: epochOf(read, summary),
    traced: fields(read.at(summary, ['settings', 'trace'])) !== undefined,
    stop: stopOf(read, summary),
    conditions: {
      cpu: read.string(summary, 'environment', 'cpu'),
      logicalProcessors: read.number(summary, 'environment', 'logicalProcessors'),
      pluggedIn: read.boolean(summary, 'environment', 'pluggedIn'),
      powerMode: read.string(summary, 'environment', 'powerMode'),
      dockerCpus: read.number(summary, 'environment', 'docker', 'cpus'),
      dockerMemoryGiB: Math.round((read.number(summary, 'environment', 'docker', 'memoryBytes') / 2 ** 30) * 10) / 10,
      systemCpus: read.string(summary, 'settings', 'cpusets', 'system'),
      clientCpus: read.string(summary, 'settings', 'cpusets', 'clients'),
      images: read.keys(summary, 'environment', 'images'),
    },
    floors: {
      fsyncPerSecond: read.number(summary, 'floors', 'fsync', 'opsPerSecond'),
      selectP50Ms: read.number(summary, 'floors', 'selectOne', 'p50Ms'),
      emptyEndpointP50Ms: read.number(summary, 'floors', 'emptyEndpoint', 'p50Ms'),
    },
    runs: runs.map((run) => runRecord(read, run)),
    drops: ofKind('drop').map((run) => dropRun(read, run)),
    ladder: [...new Set(ofKind('capacity').flatMap((run) => (read.role(run, 'role') === 'cell' ? [read.number(run, 'plan', 'rate')] : [])))].sort(
      (a, b) => a - b,
    ),
    capacities: read.listOrNone(summary, 'capacities').map((capacity) => ({
      approach: read.approach(capacity, 'approach'),
      connections: read.number(capacity, 'databaseConnections'),
      sustained: read.numberOrNull(capacity, 'sustained'),
      ceiling: read.number(capacity, 'ceiling'),
    })),
    capacityProbes: read.listOrNone(summary, 'probes').map((probe) => ({
      approach: read.approach(probe, 'approach'),
      connections: read.number(probe, 'databaseConnections'),
      offered: read.number(probe, 'offered'),
      achieved: read.number(probe, 'achieved'),
      used: read.boolean(probe, 'used'),
    })),
  }
}

function e0Run({ file, date, name }: SummaryFile): E0Run {
  const read = new Reading(file)
  const summary = summaryOf(file)
  const planted = ['idle', 'vmCpu', 'vmIo', 'windowsCpu']
  const measured = ['walLevels', 'queueWalLevels', 'claimScriptAppendfsync']
  return {
    name,
    date,
    commit: read.string(summary, 'commit'),
    epoch: epochOf(read, summary),
    passes: read.boolean(summary, 'passes'),
    noise: [
      ...read.strings(summary, 'g3', 'noise'),
      ...read.strings(summary, 'pool', 'noise'),
      ...measured.flatMap((step) =>
        read.at(summary, [step]) === undefined ? [] : read.list(summary, step, 'runs').flatMap((run) => read.strings(run, 'noise')),
      ),
    ],
    plantedCaught: planted.every((step) => read.boolean(summary, 'planted', step, 'passes')),
    generatorPasses: read.boolean(summary, 'g3', 'passes'),
    pool: {
      vcpus: read.number(summary, 'pool', 'chosen', 'vcpus'),
      rate: read.number(summary, 'pool', 'chosen', 'rate'),
      lagP99Ms: read.number(summary, 'pool', 'chosen', 'worstScheduleLagP99Ms'),
    },
    walLevels: {
      replica: read.number(summary, 'walLevels', 'replica', 'throughput'),
      logical: read.number(summary, 'walLevels', 'logical', 'throughput'),
    },
  }
}

function e5Run({ file, date, name }: SummaryFile): E5Run {
  const read = new Reading(file)
  const summary = summaryOf(file)
  const rate = (...path: string[]) => read.number(summary, ...path, 'hashesPerSecond')
  return {
    name,
    date,
    commit: read.string(summary, 'commit'),
    passes: read.boolean(summary, 'passes'),
    difficulty: read.number(summary, 'work', 'difficulty'),
    challengeHashes: read.list(summary, 'solves', 'challenges').map((challenge) => read.number(challenge, 'hashes')),
    opensslPCore: rate('opensslHashesPerSecond', 'pCore'),
    opensslPCoreWithoutSha: rate('opensslHashesPerSecond', 'pCoreWithoutSha'),
    opensslECore: rate('opensslHashesPerSecond', 'eCore'),
    nodeOneVcpu: rate('nodeHashesPerSecond', 'oneVcpu'),
    joinsCosted: read.number(summary, 'settings', 'joinsCosted'),
    coreSecondsPerJoinsCosted: read.number(summary, 'script', 'coreSecondsPerJoinsCosted'),
    checkUs: read.number(summary, 'apiCheck', 'perCheckUs'),
  }
}

function phoneRun({ file, date, name }: SummaryFile): PhoneRun {
  const read = new Reading(file)
  const summary = summaryOf(file)
  return {
    name,
    date,
    commit: read.string(summary, 'commit'),
    model: read.string(summary, 'model'),
    runs: read.keys(summary, 'passes').map((page) => {
      const run = runOf(read.strings(summary, 'passes', page).join('\n'))
      return run?.status.name === 'complete' ? run : read.fail(['passes', page], "complete run in the /pow page's text")
    }),
  }
}

function e5Series(root: string): Pick<Results, 'e5' | 'phones'> {
  const { e5 = [], phone = [], ...others } = Object.groupBy(filesOf(root, 'e5'), ({ name }) => name.replace(/-\d+$/, ''))
  const [other] = Object.values(others).flat()
  if (other !== undefined) throw new Error(`${other.file} is neither an e5 nor a phone summary, so the results page can't read it`)
  return { e5: e5.map(e5Run), phones: phone.map(phoneRun) }
}

function campaign({ file, date }: SummaryFile): Campaign {
  const read = new Reading(file)
  const summary = summaryOf(file)
  const cases = new Map(read.keys(summary, 'paths').map((key) => [key, read.keys(summary, 'paths', key)]))
  const runs = read.list(summary, 'lines').map((line, index) => {
    const run = {
      approach: read.approach(line, 'kind', 'approach'),
      fault: read.fault(line, 'kind', 'fault'),
      wrong: read.list(line, 'wrong').length,
      paths: read.strings(line, 'paths'),
    }
    const known = cases.get(caseOf(run)) ?? []
    return run.paths.every((path) => known.includes(path)) ? run : read.fail(['lines', String(index), 'paths'], `paths listed under paths.${caseOf(run)}`)
  })
  return { date, commit: read.string(summary, 'commit'), runs, cases }
}

export function readResults(root: string): Results {
  return {
    e0: filesOf(root, 'e0').map(e0Run),
    e1a: filesOf(root, 'e1a-all').map(session),
    e1b: filesOf(root, 'e1b-all').map(session),
    e1b20k: filesOf(root, 'e1b-all-20k').map(session),
    e3: filesOf(root, 'e3').map(session),
    e2: filesOf(root, 'e2').map(session),
    e3Room: filesOf(root, 'e3-room').map(session),
    e4: filesOf(root, 'e4').map(session),
    e4Early: filesOf(root, 'e4-early').map(session),
    ...e5Series(root),
    e6: filesOf(root, 'e6').map(session),
    campaigns: filesOf(root, 'campaign').map(campaign),
  }
}

export const committedResults = (): Results => readResults(join(process.cwd(), '..', '..', 'bench', 'results'))
