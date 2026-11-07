import type { Rule } from 'eslint'

const forbidden = {
  startClock:
    /(?<![\w.])(now\s*\(\s*\)|current_timestamp|current_time|current_date|transaction_timestamp(?=\s*\()|statement_timestamp(?=\s*\()|localtimestamp|localtime)(?!\w)/gi,
  startInput: /'\s*(now|today|tomorrow|yesterday)\s*'/gi,
  qualified: /(?<![\w.])pg_catalog\s*\.\s*(clock_timestamp|timeofday|now|transaction_timestamp|statement_timestamp)(?=\s*\()/gi,
  timeofday: /(?<![\w.])timeofday(?=\s*\()/gi,
}
const reading = /(?<![\w.])clock_timestamp\s*\(/gi

export const sqlClocks: Rule.RuleModule = {
  meta: {
    type: 'problem',
    messages: {
      startClock: '{{found}} reads the start of the transaction or the statement, not the moment the statement decides, so read clock_timestamp() once',
      startInput: '{{found}} is fixed from the start of the transaction when the statement is read, so read clock_timestamp() once',
      qualified: '{{found}}() is schema-qualified, so the stepped tests cannot shadow it: call clock_timestamp() unqualified',
      timeofday: '{{found}}() is a wall reading the stepped tests cannot shadow, so use clock_timestamp()',
      readings: '{{found}} clock_timestamp() readings in one statement, which can differ, so read it once through c',
    },
    schema: [],
  },
  create(context) {
    const check = (node: Rule.Node, sql: string) => {
      for (const [messageId, pattern] of Object.entries(forbidden)) {
        for (const [found] of sql.matchAll(pattern)) context.report({ node, messageId, data: { found } })
      }
      const readings = [...sql.matchAll(reading)].length
      if (readings > 1) context.report({ node, messageId: 'readings', data: { found: String(readings) } })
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
