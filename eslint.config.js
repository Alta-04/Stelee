import js from '@eslint/js';
import globals from 'globals';

export default [
  {
    ignores: [
      'node_modules/',
      'dist/',
      'lib/onnxruntime-web/',
      'lib/tesseract.min.js',
      'lib/worker.min.js',
      'lib/tesseract-core-simd.wasm.js',
    ],
  },
  js.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: { ...globals.browser, ...globals.webextensions },
    },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' }],
      'no-empty': ['error', { allowEmptyCatch: true }],
    },
  },
  {
    // Classic scripts loaded with <script> or injected into pages.
    files: ['lib/rules.js', 'lib/page/pageTools.js', 'offscreen.js'],
    languageOptions: { sourceType: 'script', globals: { ...globals.browser, ...globals.webextensions, ort: 'readonly', Tesseract: 'readonly' } },
  },
  {
    files: ['tests/**', 'scripts/**'],
    languageOptions: { globals: { ...globals.node } },
  },
];
