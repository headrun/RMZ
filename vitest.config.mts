import { defineConfig } from 'vitest/config';

export default defineConfig({
  oxc: { jsx: { runtime: 'automatic' } },
  test: {
    include: [
      'services/*/tests/**/*.spec.ts', 'packages/*/tests/**/*.spec.ts',
      'packages/web-ui/tests/**/*.spec.tsx', 'packages/connectors/*/tests/**/*.spec.ts',
      'apps/web/*/tests/**/*.spec.{ts,tsx}', 'tests/**/*.spec.ts',
      'specs/ui/employee/tests/**/*.spec.ts',
    ],
    maxWorkers: 2,
    coverage: {
      provider: 'v8',
      include: [
        'services/*/src/**/*.ts', 'packages/connectors/*/src/**/*.ts',
        'apps/web/*/{app,src}/**/*.{ts,tsx}', 'packages/{db-core,api-clients,service-runtime,auth-rbac,events,observability}/src/**/*.ts',
        'packages/{device-adapters,mobile-scanner-nfc-wallet,platform-runtime,employee-journeys}/src/**/*.ts',
        'packages/web-ui/src/**/*.{ts,tsx}',
      ],
      reporter: ['json-summary', 'text-summary'],
      reportsDirectory: 'coverage/components',
    },
  },
});
