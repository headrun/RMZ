import { describe, it, expect } from 'vitest';
import { domains } from '@rmz/contracts';
import { exerciseDomain } from './harness.ts';

describe('private SQL lifecycle and committed public permissions', () => {
  const names = domains.map(domain => domain.name);
  it('has independent restart exercises for each service', () => {
    expect(new Set(names).size).toBe(13);
  });
  for (const service of names) {
    it(service, async () => {
      const { exercise } = await import(`../../services/${service}/tests/durability.integration.ts`);
      expect(exercise).toBeTypeOf('function');
      await exerciseDomain(service, exercise);
    }, 120_000);
  }
});
