// Device-independent component verification. Installed-device acceptance is separate.
module.exports = {
  preset: 'jest-expo',
  resolver: require.resolve('react-native-reanimated/jest/resolver.js'),
  moduleNameMapper: { '^lucide-react-native$': '<rootDir>/node_modules/lucide-react-native/dist/cjs/lucide-react-native.js' },
  setupFilesAfterEnv: ['<rootDir>/tools/ci/jest-native.cjs'],
  transformIgnorePatterns: require('jest-expo/jest-preset').transformIgnorePatterns.map(
    pattern => pattern.replace('(.pnpm|', '(.pnpm|@shopify/flash-list|')
  ),
  // Pure .spec.ts package suites run under Vitest. Native package UI is .spec.tsx.
  testMatch: ['<rootDir>/tests/mobile/employee-contract/**/*.spec.tsx', '<rootDir>/apps/mobile/*/tests/**/*.spec.ts?(x)', '<rootDir>/packages/mobile-*/tests/**/*.spec.tsx'],
  transform: {
    '^.+\\.[jt]sx?$': ['babel-jest', { babelrc: false, configFile: false, presets: ['babel-preset-expo'] }],
  },
  collectCoverageFrom: ['apps/mobile/*/{app,src}/**/*.{ts,tsx}', '!**/*.d.ts'],
  coverageReporters: ['json-summary', 'text-summary'],
  coverageDirectory: '<rootDir>/coverage/mobile',
  clearMocks: true,
  maxWorkers: 2,
};
