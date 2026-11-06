export type ColumnValue = string | null

export interface RowChange {
  table: string
  kind: 'INSERT' | 'UPDATE' | 'DELETE' | 'TRUNCATE'
  columns: ReadonlyMap<string, ColumnValue>
}

export interface Transaction {
  xid: string
  committedAt: Date
  committedAtMicros: number
  changes: RowChange[]
}

const changeLine = /^table (.+?): (INSERT|UPDATE|DELETE|TRUNCATE): (.*)$/s
const commitLine = /^COMMIT (\d+) \(at (.+)\)$/
const timestamp = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(\.\d+)?([+-]\d{2})(?::?(\d{2}))?$/

export function decodeTransactions(lines: readonly string[]): Transaction[] {
  const transactions: Transaction[] = []
  let open: { xid: string; changes: RowChange[] } | undefined
  for (const line of lines) {
    if (line.startsWith('BEGIN ')) {
      if (open) throw new Error(`transaction ${open.xid} never committed before ${line}`)
      open = { xid: line.slice('BEGIN '.length), changes: [] }
      continue
    }
    const commit = commitLine.exec(line)
    if (commit) {
      if (!open || commit[1] !== open.xid || commit[2] === undefined) throw new Error(`a commit without its transaction: ${line}`)
      transactions.push({ xid: open.xid, committedAt: parseTimestamp(commit[2]), committedAtMicros: parseMicros(commit[2]), changes: open.changes })
      open = undefined
      continue
    }
    if (!line.startsWith('table ')) continue
    if (!open) throw new Error(`a change outside a transaction: ${line}`)
    open.changes.push(...parseChanges(line))
  }
  if (open) throw new Error(`transaction ${open.xid} never committed`)
  return transactions
}

export function parseMicros(text: string): number {
  const [, date, time, fraction = '', hours, minutes = '00'] = timestamp.exec(text) ?? []
  if (date === undefined || time === undefined || hours === undefined) throw new Error(`not a timestamp: ${text}`)
  return Date.parse(`${date}T${time}${hours}:${minutes}`) * 1000 + Number(`${fraction.slice(1)}000000`.slice(0, 6))
}

export function parseTimestamp(text: string): Date {
  return new Date(Math.floor(parseMicros(text) / 1000))
}

function parseChanges(line: string): RowChange[] {
  const [, tables, kind, rest] = changeLine.exec(line) ?? []
  if (tables === undefined || rest === undefined || (kind !== 'INSERT' && kind !== 'UPDATE' && kind !== 'DELETE' && kind !== 'TRUNCATE')) {
    throw new Error(`not a row change: ${line}`)
  }
  if (kind === 'TRUNCATE') return tables.split(', ').map((table) => ({ table: unqualified(table), kind, columns: new Map() }))
  return [{ table: unqualified(tables), kind, columns: rest === '(no-tuple-data)' ? new Map() : parseColumns(rest) }]
}

function unqualified(table: string): string {
  return table.slice(table.indexOf('.') + 1)
}

function parseColumns(text: string): Map<string, ColumnValue> {
  const columns = new Map<string, ColumnValue>()
  let at = 0
  while (at < text.length) {
    if (text.startsWith('old-key: ', at)) {
      at += 'old-key: '.length
      continue
    }
    if (text.startsWith('new-tuple: ', at)) {
      columns.clear()
      at += 'new-tuple: '.length
      continue
    }
    const typeStart = text.indexOf('[', at)
    const valueStart = text.indexOf(']:', typeStart) + 2
    if (typeStart < 0 || valueStart < 2) throw new Error(`not a column list: ${text}`)
    const name = text.slice(at, typeStart)
    const [value, end] = text[valueStart] === "'" ? readQuoted(text, valueStart) : readBare(text, valueStart)
    columns.set(name, value)
    at = end + 1
  }
  return columns
}

function readQuoted(text: string, start: number): [string, number] {
  let value = ''
  let at = start + 1
  for (;;) {
    const quote = text.indexOf("'", at)
    if (quote < 0) throw new Error(`an unterminated value: ${text}`)
    value += text.slice(at, quote)
    if (text[quote + 1] !== "'") return [value, quote + 1]
    value += "'"
    at = quote + 2
  }
}

function readBare(text: string, start: number): [ColumnValue, number] {
  const space = text.indexOf(' ', start)
  const end = space < 0 ? text.length : space
  const raw = text.slice(start, end)
  return [raw === 'null' ? null : raw, end]
}
