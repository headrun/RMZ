import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import type { Pool } from 'pg';
import { createPostgresService } from '../../services/runner-delivery/src/index.ts';
import { a, configuration, operationId, ready, worker } from '../../services/runner-delivery/tests/fixtures.ts';
import { inspect } from './cluster.ts';

// PRD-14 / W-19. Keep an actual claimed job and its encrypted command receipt
// across restore. The order and active grant reader remain synthetic.
export async function claim(pool: Pool, key: Buffer, restored = false) {
  const delivery = createPostgresService({
    ...configuration, ...(restored ? { loadOrder: () => { throw new Error('Unexpected order lookup on replay'); } } : {}),
  }, {
    pool, key, verify: (actor, permission) => [worker, a].some(expected =>
      isDeepStrictEqual(actor, expected) && expected.permissions.includes(permission)),
  });
  const id = await delivery.consume(ready(), worker);
  assert.ok(id);
  const receipt = await delivery.dispatch({
    domain: 'runner-delivery', operation: 'claimDelivery', authority: a,
    tenant: a.tenant, campus: a.campus, correlationId: 'restore-probe',
    operationId: operationId(1), input: { id, expectedVersion: 1 },
  });
  await inspect(pool, async admin => {
    const jobs = await admin.query('SELECT delivery_id,runner_id,state,version::int FROM delivery_jobs');
    assert.deepEqual(jobs.rows, [{ delivery_id: id, runner_id: a.principal, state: 'ASSIGNED', version: 2 }]);
    assert.equal((await admin.query('SELECT FROM idempotency')).rowCount, 1);
  });
  return { id, receipt };
}
