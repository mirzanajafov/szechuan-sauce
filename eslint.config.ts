import js from '@eslint/js'
import type { Rule } from 'eslint'
import { defineConfig } from 'eslint/config'
import tseslint from 'typescript-eslint'
import { sqlClocks } from './tools/sql-clocks.ts'

const noComments: Rule.RuleModule = {
  meta: {
    type: 'problem',
    messages: { comment: 'Comments are not allowed in this repository.' },
    schema: [],
  },
  create(context) {
    return {
      Program() {
        for (const { loc } of context.sourceCode.getAllComments()) {
          if (loc) context.report({ loc, messageId: 'comment' })
        }
      },
    }
  },
}

export default defineConfig(
  { ignores: ['**/dist', '**/dist-mutants', '**/generated', '**/.next', '**/next-env.d.ts'] },
  js.configs.recommended,
  tseslint.configs.strictTypeChecked,
  tseslint.configs.stylisticTypeChecked,
  {
    linterOptions: { noInlineConfig: true },
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    plugins: { repo: { rules: { 'no-comments': noComments, 'sql-clocks': sqlClocks } } },
    rules: {
      'repo/no-comments': 'error',
      '@typescript-eslint/no-extraneous-class': ['error', { allowWithDecorator: true }],
    },
  },
  {
    files: ['apps/*/src/**/*.ts', 'packages/*/src/**/*.ts', 'tools/*/src/**/*.ts'],
    rules: { 'repo/sql-clocks': 'error' },
  },
)
