const current = require('./jest.config.cjs');
module.exports = {
  ...current,
  roots: ['<rootDir>/tools/headrun/mobile', '<rootDir>/tools/headrun/native'],
  testMatch: ['<rootDir>/tools/headrun/{mobile,native}/**/*.spec.tsx'],
  collectCoverageFrom: ['tools/headrun/{mobile,native}/**/*.tsx', '!**/tests/**'],
  coverageDirectory: '<rootDir>/coverage/pilot-expo',
};
