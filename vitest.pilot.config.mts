import { defineConfig } from 'vitest/config';

export default defineConfig({
  oxc: { jsx: { runtime: 'automatic' } },
  test: {
    include: ['tools/headrun/**/*.spec.ts', 'tools/headrun/portals/**/*.spec.tsx'],
    maxWorkers: 2,
    coverage: { provider: 'v8', reporter: ['json-summary','text-summary'], reportsDirectory: 'coverage/pilot' },
  },
});
