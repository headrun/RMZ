import { globSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export function assess(root, summary, files, minimum = 80) {
  if (!files.length) throw new Error('Empty coverage inventory');
  let total = 0;
  let covered = 0;
  for (const file of files) {
    const record = summary[resolve(file)]?.lines;
    if (!record || !Number.isSafeInteger(record.total) || !Number.isSafeInteger(record.covered)
        || record.covered > record.total || record.covered < 0) throw new Error('Missing or invalid coverage for ' + file);
    total += record.total;
    covered += record.covered;
  }
  if (!total || 100 * covered < minimum * total) {
    throw new Error(root + ': ' + covered + '/' + total + ' lines, required ' + minimum + '%');
  }
  return { root, covered, total, percent: (100 * covered / total).toFixed(2) };
}

// A shared connector package can host several independent transports.
// Check every executable source as well as the package as a whole.
export function checkConnectorSources(report, sources) {
  for (const file of sources) {
    const record = report[resolve(file)]?.lines;
    if (record?.total === 0 && record.covered === 0) continue;
    assess(file, report, [file]);
  }
}

export function checkCoverage() {
  const results = [];
  const failures = [];
  const masks = [
    ['apps/mobile/*', 6, 'mobile'], ['apps/web/*', 4, 'components'],
    ['services/*', 14, 'components'], ['packages/connectors/*', 3, 'components'],
    ['packages/{device-adapters,mobile-scanner-nfc-wallet,platform-runtime,employee-journeys}', 4, 'components'],
    ['packages/{db-core,api-clients,service-runtime,auth-rbac,events,observability,web-ui}', 7, 'components'],
  ];
  for (const [glob, minimum, suite] of masks) {
    const report = JSON.parse(readFileSync('coverage/' + suite + '/coverage-summary.json', 'utf8'));
    const directories = globSync(glob + '/package.json').map(path => dirname(path)).sort();
    if (directories.length < minimum) failures.push(glob + ': missing workspaces');
    for (const dir of directories) {
      const sources = globSync(dir + '/{app,src}/**/*.{ts,tsx}').filter(file => !file.endsWith('.d.ts'));
      const measured = Object.keys(report).filter(file => file !== 'total' && relative(dir, file).split(sep)[0] !== '..');
      try {
        const inventory = [...new Set([...sources.map(file => resolve(file)), ...measured])];
        const result = assess(dir, report, inventory);
        if (dir.startsWith('packages/connectors/')) checkConnectorSources(report, inventory);
        results.push(result);
      } catch (error) {
        failures.push(error.message);
      }
    }
  }
  console.table(results);
  if (failures.length) throw new Error(failures.join('\n'));
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) checkCoverage();
