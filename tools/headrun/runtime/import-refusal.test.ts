import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { operations, type Input } from '@rmz/contracts';
import { createApiClient } from '../../../packages/api-clients/src/index.ts';
import { serviceNames } from '../../../packages/platform-runtime/src/index.ts';
import { createAdminPasswordVerifier, createPostgresService } from '../../../services/identity-and-tenancy/src/index.ts';
import { withPilotCluster } from '../database/fixture.ts';
import { identityOptions } from '../identity/index.ts';
import { createCampusRuntime, type CampusSession } from './index.ts';

test('Tenant import records only a scoped S01 policy refusal and protects its key across sign-in', async t => {
  await withPilotCluster(async db => {
    const keys = new Map(serviceNames.map(name => [name, randomBytes(32)]));
    const password = randomBytes(32).toString('base64url');
    const admin = { totpSecret: randomBytes(32), passwordVerifier: await createAdminPasswordVerifier(password) };
    let active: CampusSession | undefined;
    const runtime = await createCampusRuntime({
      admin, pool: db.pool, key: name => keys.get(name)!,
      current: async (session, signal) => active === session && !signal.aborted,
    });
    const now = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now });
    async function signIn() {
      const sent: { challengeId: string; otp: string }[] = [];
      await runtime.identity.request('tenant', async message => { sent.push(message); });
      const counter = Buffer.alloc(8);
      counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
      const mac = createHmac('sha256', admin.totpSecret).update(counter).digest();
      const totp = String((mac.readUInt32BE(mac[31] & 15) & 0x7fffffff) % 100000000).padStart(8, '0');
      const { sessionId } = await runtime.identity.verify('tenant', { ...sent[0], password, totp });
      return active = { sessionId, portal: 'tenant', mfaVerified: true, expiresAtMs: Date.now() + 600_000 };
    }

    try {
      const session = await signIn();
      const [actor, parking] = await runtime.authorities(session);
      const operation = 'importEmployees';
      const domain = 'identity-and-tenancy';
      const inspect = db.inspect(domain);
      const status = async (id: string, login = session, grantId = actor.grantId) =>
        (await runtime.outcome(login, grantId, operation, id)).status;
      const client = (grantId: string) => createApiClient({
        authority: actor, correlationId: randomUUID,
        async transport(request) {
          const headers = { ...request.headers, 'x-rmz-grant-id': grantId, 'x-rmz-session-id': session.sessionId };
          const response = await runtime.request(session, { ...request, headers });
          return { ...response, body: JSON.parse(response.body) };
        },
      });
      const hr = client(actor.grantId);
      const employee = { name: 'Mira Rao', employeeNumber: 'SYN-01', workEmail: 'mira@example.invalid' };
      const outside = { ...employee, workEmail: 'mira@example.org' };
      const batchRef = randomUUID();
      const blocked: Input<'importEmployees'> = { batchRef, source: { kind: 'INDIVIDUAL', employee: outside } };
      const corrected: Input<'importEmployees'> = { batchRef, source: { kind: 'INDIVIDUAL', employee } };
      const forbidden = { code: 'FORBIDDEN', status: 403 };
      const edge = randomUUID();
      await assert.rejects(client(parking.grantId).call(operation, blocked, { idempotencyKey: edge }), forbidden);
      assert.equal(await status(edge), 'PENDING');
      assert.equal((await inspect.query('SELECT 1 FROM idempotency WHERE operation_id=$1', [edge])).rowCount, 0);

      const refusal = randomUUID();
      await assert.rejects(hr.call(operation, blocked, { idempotencyKey: refusal }), forbidden);
      assert.equal(await status(refusal), 'REJECTED');
      assert.equal(await status(refusal, session, parking.grantId), 'PENDING');
      const audit = await inspect.query(
        'SELECT outcome, reason FROM audit WHERE action=$1 AND actor_id=$2 AND grant_id=$3',
        [operations.importEmployees.permission, actor.principal, actor.grantId],
      );
      assert.deepEqual(audit.rows, [{ outcome: 'DENIED', reason: 'FORBIDDEN' }]);
      await assert.rejects(hr.call(operation, corrected, { idempotencyKey: refusal }), { code: 'IDEMPOTENCY_CONFLICT' });
      assert.equal(await status(refusal), 'REJECTED');
      const bulk = randomUUID();
      await assert.rejects(hr.call(operation, {
        batchRef: randomUUID(), source: { kind: 'BULK', rows: [employee, outside] },
      }, { idempotencyKey: bulk }), forbidden);
      assert.equal(await status(bulk), 'REJECTED');

      // A rejected command did not consume its batch reference or create a roster entry.
      const accepted = randomUUID();
      const review = await hr.call(operation, corrected, { idempotencyKey: accepted });
      assert.equal(review.state, 'REVIEW');
      assert.equal(review.ready, 1);
      assert.equal(review.issues, 0);
      assert.equal(await status(accepted), 'CONFIRMED');
      await assert.rejects(hr.call(operation, blocked, { idempotencyKey: accepted }), { code: 'IDEMPOTENCY_CONFLICT' });
      assert.equal(await status(accepted), 'CONFIRMED');
      assert.equal((await hr.call('getEmployeeImport', { id: review.importId })).state, 'REVIEW');

      const options = identityOptions(admin);
      const owner = (policy: typeof options.employeeImportEligible | undefined) => createPostgresService({
        ...options, employeeImportEligible: policy,
      }, {
        pool: db.pool(domain), key: keys.get(domain)!,
        verify: (candidate, action) => candidate.sessionId === session.sessionId && action === operations.importEmployees.permission,
      });
      const command = (input: Input<'importEmployees'>, operationId: string) => ({ domain, operation, input, operationId,
        authority: actor, correlationId: randomUUID(), tenant: actor.tenant, campus: actor.campus });
      const missing = randomUUID();
      await assert.rejects(owner(undefined).dispatch(command(blocked, missing)), { code: 'UNAVAILABLE' });
      assert.equal(await status(missing), 'PENDING');
      await assert.rejects(owner(() => false).dispatch(command(corrected, accepted)), { code: 'FORBIDDEN' });
      assert.equal(await status(accepted), 'CONFIRMED');

      await runtime.identity.revoke('tenant', session.sessionId);
      const stale = randomUUID();
      // Simulate a grant revoked after the gateway check, before S01 takes its own lock.
      await assert.rejects(owner(options.employeeImportEligible).dispatch(command(blocked, stale)), { code: 'FORBIDDEN' });
      assert.equal((await inspect.query('SELECT 1 FROM idempotency WHERE operation_id=$1', [stale])).rowCount, 0);
      t.mock.timers.setTime(now + 31_000);
      const renewed = await signIn();
      assert.equal(await status(refusal, session), 'PENDING');
      assert.equal(await status(stale, renewed), 'PENDING');
      assert.equal(await status(refusal, renewed), 'REJECTED');
      assert.equal(await status(accepted, renewed), 'CONFIRMED');
    } finally { await runtime.close(); }
  });
});
