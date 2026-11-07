import type { Rule } from 'eslint'

const catalogPrefix = /(?<![\w.])pg_catalog\s*\.\s*/gi
const startClock =
  /(?<![\w.])(now\s*\(\s*\)|current_timestamp|current_time|current_date|transaction_timestamp\s*\(|statement_timestamp\s*\(|localtimestamp|localtime|'now')(?!\w)/gi
const wallReading = /(?<![\w.])(clock_timestamp|timeofday)\s*\(/gi

export const sqlClocks: Rule.RuleModule = {
  meta: {
    type: 'problem',
    messages: {
      startClock: '{{clock}} reads the start of the transaction or the statement, not the moment the statement decides, so read clock_timestamp() once',
      readings: '{{count}} wall-clock readings in one statement, which can differ, so read clock_timestamp() once through c',
    },
    schema: [],
  },
  create(context) {
    const check = (node: Rule.Node, statement: string) => {
      const sql = statement.replace(catalogPrefix, '')
      for (const [clock] of sql.matchAll(startClock)) context.report({ node, messageId: 'startClock', data: { clock } })
      const readings = [...sql.matchAll(wallReading)].length
      if (readings > 1) context.report({ node, messageId: 'readings', data: { count: String(readings) } })
    }
    return {
      Literal(node) {
        if (typeof node.value === 'string') check(node, node.value)
      },
      TemplateLiteral(node) {
        check(node, node.quasis.map((quasi) => quasi.value.cooked ?? quasi.value.raw).join(' '))
      },
    }
  },
}
