export type ColumnValue = string | null

export interface RowChange {
  table: string
  kind: 'INSERT' | 'UPDATE' | 'DELETE'
  columns: ReadonlyMap<string, ColumnValue>
}

export interface Transaction {
  xid: string
  committedAt: Date
  changes: RowChange[]
}

const changeLine = /^table [^.]+\.([^:]+): (INSERT|UPDATE|DELETE): (.*)$/
const commitLine = /^COMMIT (\d+) \(at (.+)\)$/
const timestamp = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(\.\d+)?([+-]\d{2})(?::?(\d{2}))?$/

export function decodeTransactions(lines: readonly string[]): Transaction[] {
  const transactions: Transaction[] = []
  let open: { xid: string; changes: RowChange[] } | undefined
  for (const line of lines) {
    if (line.startsWith('BEGIN ')) {
      open = { xid: line.slice('BEGIN '.length), changes: [] }
      continue
    }
    const commit = commitLine.exec(line)
    if (commit) {
      if (!open || commit[1] !== open.xid || commit[2] === undefined) throw new Error(`a commit without its transaction: ${line}`)
      transactions.push({ xid: open.xid, committedAt: parseTimestamp(commit[2]), changes: open.changes })
      open = undefined
      continue
    }
    if (!open) throw new Error(`a change outside a transaction: ${line}`)
    open.changes.push(parseChange(line))
  }
  if (open) throw new Error(`transaction ${open.xid} never committed`)
  return transactions
}

export function parseTimestamp(text: string): Date {
  const match = timestamp.exec(text)
  const [, date, time, fraction = '', hours, minutes = '00'] = match ?? []
  if (date === undefined || time === undefined || hours === undefined) throw new Error(`not a timestamp: ${text}`)
  return new Date(`${date}T${time}${fraction.slice(0, 4)}${hours}:${minutes}`)
}

function parseChange(line: string): RowChange {
  const [, table, kind, rest] = changeLine.exec(line) ?? []
  if (table === undefined || rest === undefined || (kind !== 'INSERT' && kind !== 'UPDATE' && kind !== 'DELETE')) throw new Error(`not a row change: ${line}`)
  const newTuple = rest.indexOf('new-tuple: ')
  const tuple = newTuple >= 0 ? rest.slice(newTuple + 'new-tuple: '.length) : rest
  return { table, kind, columns: tuple === '(no-tuple-data)' ? new Map() : parseColumns(tuple) }
}

function parseColumns(text: string): Map<string, ColumnValue> {
  const columns = new Map<string, ColumnValue>()
  let at = 0
  while (at < text.length) {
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
