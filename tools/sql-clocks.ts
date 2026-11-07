import type { Rule } from 'eslint'

const qualifierSpacing = /\s*\.\s*/g
const forbidden = {
  startClock:
    /(?<![\w.])(now\s*\(\s*\)|current_timestamp|current_time|current_date|transaction_timestamp(?=\s*\()|statement_timestamp(?=\s*\()|localtimestamp|localtime)(?!\w)/gi,
  qualified: /(?<![\w.])pg_catalog\.(clock_timestamp|timeofday|now|transaction_timestamp|statement_timestamp)(?=\s*\()/gi,
  timeofday: /(?<![\w.])timeofday(?=\s*\()/gi,
}
const quotedLiteral = /'(?:[^']|'')*'/g
const startInput = /\b(now|today|tomorrow|yesterday)\b/i
const reading = /(?<![\w.])clock_timestamp\s*\(/gi

export const sqlClocks: Rule.RuleModule = {
  meta: {
    type: 'problem',
    messages: {
      startClock: '{{found}} reads the start of the transaction or the statement, not the moment the statement decides, so read clock_timestamp() once',
      startInput: '{{found}} is fixed from the start of the transaction when the statement is read, so read clock_timestamp() once',
      qualified: '{{found}}() is schema-qualified, so the stepped tests cannot shadow it: call clock_timestamp() unqualified',
      timeofday: '{{found}}() is a wall reading the stepped tests cannot shadow, so use clock_timestamp()',
      readings: '{{count}} clock_timestamp() readings in one statement, which can differ, so read it once through c',
    },
    schema: [],
  },
  create(context) {
    const check = (node: Rule.Node, statement: string) => {
      const sql = statement.replace(qualifierSpacing, '.')
      for (const [messageId, pattern] of Object.entries(forbidden)) {
        for (const [found] of sql.matchAll(pattern)) context.report({ node, messageId, data: { found } })
      }
      for (const [literal] of sql.matchAll(quotedLiteral)) {
        if (startInput.test(literal)) context.report({ node, messageId: 'startInput', data: { found: literal } })
      }
      const readings = [...sql.matchAll(reading)].length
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
