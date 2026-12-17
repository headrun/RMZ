import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Authority, Input, Output } from '@rmz/contracts';
import { domain } from '@rmz/contracts/identity-and-tenancy';
import {
  createAdminPasswordVerifier, createPostgresService, type Options,
} from '../../services/identity-and-tenancy/src/index.ts';
import { withDatabase } from '../postgres/harness.ts';
import { digest, invitationPlan, onboardingFixture } from './import.ts';

const site = { tenant: 'migration-tenant', campus: 'migration-campus' };
const adminId = 'migration-admin';
const queuePermission = domain.name + '.invitations';
const reconciler: Authority = {
  ...site, resource: site.tenant, role: 'identity-reconciler', principal: 'migration-worker',
  sessionId: randomUUID(), grantId: randomUUID(), grantVersion: 1, permissions: [queuePermission],
};
type Operation = keyof typeof domain.operations;

const start = performance.now();
function checkpoint(message: string) {
  console.log('W-08 local PostgreSQL +' + ((performance.now() - start) / 1000).toFixed(1) + 's ' + message);
}

void withDatabase(domain.name, async (pool, restart) => {
  const input = onboardingFixture();
  const plan = invitationPlan({ ...site, cohort: 'new-hires' }, input);
  assert.equal(plan.issues.length, 12);
  assert.equal(plan.invitations.size, 3988);
  const key = randomBytes(32);
  const password = randomBytes(32).toString('base64url');
  const sent = new Map<string, string>();
  const sessions: Authority[] = [];
  const options: Options = {
    accounts: [{
      uid: adminId, passwordVerifier: await createAdminPasswordVerifier(password),
      totpSecret: Buffer.from('12345678901234567890123456789012'), // RFC 6238 SHA-256 test vector
      grants: [{ tenantId: site.tenant, campusId: site.campus, resourceId: site.tenant, level: 3, role: 'tenant-admin' }],
    }],
    clock: () => 59000,
    sendOtp({ challengeId, uid, otp }) {
      assert.equal(uid, adminId);
      sent.set(challengeId, otp);
    },
    onSession(records) {
      assert.equal(records.length, 1);
      const [record] = records;
      assert(record.mfaVerified && record.level === 3);
      sessions.push(record.authority);
    },
  };
  // Keep the synthetic upstream verifier independent of S01's live grant check
  // inside its transaction. Only a successfully issued admin session can import.
  const connect = () => createPostgresService(options, {
    pool, key,
    verify: (actor, permission) => actor.tenant === site.tenant && actor.campus === site.campus
      && actor.permissions.includes(permission) && (
        (actor.role === 'bootstrap' && permission === domain.name + '.bootstrap')
        || isDeepStrictEqual(actor, reconciler)
        || sessions.some(session => isDeepStrictEqual(actor, session))
      ),
  });
  let service = connect();
  async function run<K extends Operation>(operation: K, input: Input<K>, authority?: Authority,
    operationId: string = randomUUID(), where = site) {
    const output = await service.dispatch({
      domain: domain.name, operation, ...where, authority, input, correlationId: randomUUID(),
      ...(domain.operations[operation].method === 'POST' ? { operationId } : {}),
    });
    return output as Output<K>;
  }
  const queue = () => service.run(reconciler, queuePermission, instance => instance.invitations());
  async function queueDigest() {
    const invitations = await queue();
    assert.equal(invitations.length, plan.invitations.size);
    assert(invitations.every(item => item.tenant === site.tenant && item.campus === site.campus));
    assert.equal(new Set(invitations.map(item => item.uid)).size, invitations.length);
    assert.equal(new Set(invitations.map(item => item.invitationId)).size, invitations.length);
    return digest(invitations.map(item => [item.uid, item.invitationId]).sort(([a], [b]) => a.localeCompare(b)));
  }

  const { challengeId } = await run('requestOtp', { target: { kind: 'ACCOUNT', uid: adminId } });
  const otp = sent.get(challengeId);
  assert(otp);
  const signIn = await run('verifySignIn', { proof: { kind: 'ADMIN', challengeId, otp, password, totp: '46119246' } });
  assert.equal(signIn.result.state, 'SIGNED_IN');
  assert.equal(sessions.length, 1);
  const [admin] = sessions;
  assert.equal(admin.role, 'tenant-admin');
  assert.equal(admin.principal, adminId);
  assert.equal(admin.resource, site.tenant);
  const checkGrant = async () => {
    const record = await service.writer(admin, new AbortController().signal);
    assert(record?.mfaVerified && record.grantActive && record.sessionActive);
    assert.deepEqual(record.authority, admin);
  };
  await checkGrant();

  const initial = await run('importEmployees', input, admin);
  const id = initial.importId;
  const expected = { importId: id, state: 'REVIEW', version: 1, issues: 12, skipped: 0, ready: 3988 };
  assert.deepEqual(initial, expected);
  const confirm = { id, expectedVersion: initial.version };
  await assert.rejects(run('confirmEmployeeImport', confirm, admin, randomUUID(), { ...site, tenant: 'elsewhere' }),
    { code: 'FORBIDDEN' });
  await assert.rejects(run('confirmEmployeeImport', confirm, admin), { code: 'CONFLICT' });
  checkpoint('4,000 staged, premature and cross-tenant confirmation denied');

  const exceptions = new Map<number, string>();
  const rowIds = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 40; page++) {
    const { rows, nextCursor, ...summary } = await run('getEmployeeImport', { id, cursor, limit: 100 }, admin);
    assert.deepEqual(summary, expected);
    assert.equal(rows.length, 100);
    for (const row of rows) {
      assert.equal(row.position, rowIds.size + 1);
      assert(!row.skipped && !row.employmentId && !rowIds.has(row.rowId));
      rowIds.add(row.rowId);
      if (row.issue) {
        assert.equal(row.issue, 'INVALID');
        exceptions.set(row.position, row.rowId);
      }
    }
    assert.equal(Boolean(nextCursor), page < 39);
    cursor = nextCursor;
  }
  assert.equal(rowIds.size, 4000);
  assert.deepEqual([...exceptions.keys()], plan.issues);
  for (const rowId of exceptions.values()) {
    const review = await run('resolveImportRow', {
      id, rowId, expectedVersion: expected.version, resolution: { action: 'SKIP' },
    }, admin);
    expected.issues--;
    expected.skipped++;
    expected.version++;
    assert.deepEqual(review, expected);
  }
  await assert.rejects(run('confirmEmployeeImport', confirm, admin), { code: 'VERSION_CONFLICT' });
  assert.equal((await queue()).length, 0);
  checkpoint('12 exceptions reviewed and skipped, stale version denied, queue empty');

  const operationId = randomUUID();
  const command = { id, expectedVersion: expected.version };
  const committed = await run('confirmEmployeeImport', command, admin, operationId);
  const final = { ...expected, state: 'COMMITTED', version: expected.version + 1 };
  assert.deepEqual(committed, { ...final, invitationsQueued: plan.invitations.size, codesAvailable: 0 });
  const before = await queueDigest();
  checkpoint('3,988 unique invitations committed and checked');

  pool = await restart();
  service = connect();
  await checkGrant();
  const retry = await run('confirmEmployeeImport', command, admin, operationId);
  assert.deepEqual(retry, committed);
  const { rows, nextCursor, ...summary } = await run('getEmployeeImport', { id, limit: 1 }, admin);
  assert.deepEqual(summary, final);
  assert(nextCursor && rows[0].employmentId && !rows[0].skipped);
  assert.equal(await queueDigest(), before);
  assert.equal(sent.size, 1);
  checkpoint('service and pool restarted, grant rechecked, retry retained the same 3,988 invitations');
});
