const { defineConfig } = require('eslint/config');
const expo = require('eslint-config-expo/flat');

module.exports = defineConfig([
  expo,
  {
    files: ['services/**/*.mjs', 'tests/**/*.mjs', 'specs/**/*.mjs', 'tools/**/*.mjs'],
    // These are Node 24 modules, including JSON import attributes and byte buffers.
    languageOptions: { ecmaVersion: 'latest', globals: { Buffer: 'readonly' } },
  },
  {
    ignores: ['**/.expo/**', '**/dist/**', '**/expo-env.d.ts', '**/ios/**', '**/android/**'],
  },
]);
