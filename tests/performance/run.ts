import { runLocalSmoke } from './smoke.ts';

async function run() {
  const { samples, ...report } = await runLocalSmoke();
  const statuses: Record<string, number> = {};
  for (const sample of samples) {
    const key = sample.status?.toString() ?? 'no-response';
    statuses[key] = (statuses[key] ?? 0) + 1;
  }
  console.log(JSON.stringify({ ...report, statuses }, null, 2));
  if (report.total.failures > 0) process.exitCode = 1;
}

run().catch(() => {
  console.error('Local smoke could not complete. Run the scoped Vitest suite for diagnostics.');
  process.exitCode = 1;
});
