import js from '@eslint/js';
import globals from 'globals';

// Readability limits: small functions, shallow nesting, low branching.
const limits = {
  complexity: ['error', 10],
  'max-depth': ['error', 3],
  'max-params': ['error', 4],
  'max-nested-callbacks': ['error', 3],
  'max-lines-per-function': ['error', { max: 40, skipBlankLines: true, skipComments: true }],
  'max-statements': ['error', 20],
  'max-lines': ['error', { max: 250, skipBlankLines: true, skipComments: true }],
};

export default [
  { ignores: ['build/', 'fixtures/', 'results/', 'node_modules/', 'demo/dist/'] },
  js.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
      globals: { ...globals.node, ...globals.browser },
    },
    rules: {
      ...limits,
      'prefer-const': 'error',
      eqeqeq: 'error',
      'no-var': 'error',
      'no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', ignoreRestSiblings: true },
      ],
    },
  },
  {
    // Test bodies are long but linear.
    files: ['test/**', 'scripts/**'],
    rules: { 'max-lines-per-function': 'off', 'max-statements': 'off', 'max-lines': 'off' },
  },
];
