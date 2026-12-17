import { domains } from '@rmz/contracts';
import { exerciseDomain } from './harness.ts';

async function main() {
  const requested = process.argv.slice(2);
  const names = requested.length ? requested : domains.map(domain => domain.name);
  if (new Set(names).size !== names.length || (!requested.length && names.length !== 13)) {
    throw new Error('Expected a distinct test per service');
  }
  let failures = 0;
  for (const service of names) {
    if (!domains.some(d => d.name === service)) throw new Error('Unrecognised service');
    try {
      const { exercise } = await import('../../services/' + service + '/tests/durability.integration.ts');
      if (typeof exercise !== 'function') throw new Error('Missing exercise export');
      await exerciseDomain(service, exercise, 'restore');
      console.log('PASS private PostgreSQL 16 · ' + service);
    } catch (error) {
      console.error('FAIL private PostgreSQL 16 · ' + service, error);
      failures++;
    }
  }
  if (failures) throw new Error(failures + ' service database suites failed');
}
void main();
