import { defineConfig, mergeConfig } from 'vitest/config';
import unit from './vitest.config.mts';

// Always retain the ordinary component suites when measuring the combined gate.
export default mergeConfig(unit, defineConfig({
  test: { include: ['tests/postgres/*.pg.ts'] },
}));
