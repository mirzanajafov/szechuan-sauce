import ts from 'typescript'

const startClock =
  /(?<![\w.])(now\s*\(\s*\)|current_timestamp|current_time|transaction_timestamp\s*\(|statement_timestamp\s*\(|localtimestamp|localtime)(?!\w)/gi
const clockReading = /(?<![\w.])clock_timestamp\s*\(/gi

export function findClockReads(name: string, text: string): string[] {
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true)
  const found: string[] = []
  const visit = (node: ts.Node): void => {
    const sql = staticText(node)
    if (sql !== undefined) {
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
      found.push(...problemsIn(sql).map((problem) => `line ${String(line)}: ${problem}`))
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

function staticText(node: ts.Node): string | undefined {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  if (ts.isTemplateExpression(node)) return [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(' ')
  return undefined
}

function problemsIn(sql: string): string[] {
  const starts = [...sql.matchAll(startClock)].map(
    ([clock]) => `${clock} reads the start of the transaction or the statement, not the moment the statement decides, so read clock_timestamp() once`,
  )
  const readings = [...sql.matchAll(clockReading)].length
  return readings > 1 ? [...starts, `${String(readings)} clock_timestamp() readings in one statement, which can differ, so read it once through c`] : starts
}
