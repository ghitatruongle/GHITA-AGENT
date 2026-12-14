/**
 * Ghita Agent - Mobile Jest Configuration
 *
 * Custom minimal config (no jest-expo preset) to avoid loading RN internals
 * that use Flow types in node_modules. All RN APIs are mocked via
 * tests/mocks/react-native.ts and tests/setup.ts.
 */
module.exports = {
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: ['**/__tests__/**/*.test.{ts,tsx}', '**/?(*.)+(spec|test).{ts,tsx}'],
  moduleNameMapper: {
    '^react-native$': '<rootDir>/tests/mocks/react-native.ts',
    // @ghita/shared's package.json is ESM-only ("exports"."import" without a
    // "require" condition), which jest's CJS resolver cannot resolve. Map it
    // to the built dist entry and let babel-jest transform its ESM (the
    // @noble exception below) — modulePathIgnorePatterns alone cannot fix an
    // exports map with no CJS entry.
    '^@ghita/shared$': '<rootDir>/../../packages/shared/dist/index.js',
  },
  transform: {
    '^.+\\.[jt]sx?$': 'babel-jest',
  },
  // Don't transform node_modules at all - everything RN-related is mocked.
  // Exception: @noble/* (ciphers/hashes) and the workspace package
  // @ghita/shared (mapped above) ship pure ESM, so babel-jest must transform
  // them or jest fails with "Cannot use import statement outside a module"
  // when socketService (and its tests) import them. The lookahead must
  // survive pnpm's nested layout:
  // node_modules/.pnpm/@noble+ciphers@2.3.0/node_modules/@noble/ciphers/aes.js
  transformIgnorePatterns: ['/node_modules/(?!.*(@noble|@ghita/shared))'],
  setupFilesAfterEnv: ['<rootDir>/tests/setup.ts'],
  collectCoverageFrom: ['src/**/*.{ts,tsx}', '!src/**/*.d.ts', '!src/index.ts'],
};
