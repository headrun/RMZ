import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Authority } from '@rmz/contracts';
import { domain, importReview } from '@rmz/contracts/identity-and-tenancy';
import { withRecords } from '../../../packages/db-core/src/index.ts';
import { lookupCommittedReceipt } from '../../../packages/service-runtime/src/index.ts';
import { checkImportDispatch, identityOutcomeKey, importRecovery } from '../../../services/identity-and-tenancy/src/import-recovery.ts';
import { createAdminPasswordVerifier, createPostgresService } from '../../../services/identity-and-tenancy/src/index.ts';
import { withDatabase } from '../../../tests/postgres/harness.ts';
import { adminBinding, identityOptions, setupIdentity } from '../identity/index.ts';

test('S01 keeps a missing employee import pending across sign-in until audited custody transfer', async t => {
  const password = randomBytes(32).toString('base64url');
  const totpSecret = randomBytes(32);
  const passwordVerifier = await createAdminPasswordVerifier(password);
  const key = randomBytes(32);
  let now = 1_800_000_000_000;
  const options = { ...identityOptions({ totpSecret, passwordVerifier }), clock: () => now };
  await withDatabase(domain.name, async (pool, restart) => {
    const persistence = () => ({ pool, key, verify: (a: Authority, permission: string) => a.permissions.includes(permission) });
    const service = () => createPostgresService(options, persistence());
    const recovery = () => importRecovery(options, persistence());
    async function signIn(portal: 'tenant' | 'admin') {
      now += 30_000;
      const identity = await setupIdentity(options, { pool, key });
      const messages: { challengeId: string; otp: string }[] = [];
      await identity.request(portal, async message => { messages.push(message); });
      const counter = Buffer.alloc(8);
      counter.writeBigUInt64BE(BigInt(Math.floor(now / 30_000)));
      const mac = createHmac('sha256', totpSecret).update(counter).digest();
      const totp = String((mac.readUInt32BE(mac[31] & 15) & 0x7fffffff) % 100_000_000).padStart(8, '0');
      const login = await identity.verify(portal, { ...messages[0], password, totp });
      const grant = await service().writer(adminBinding(portal, login.sessionId), new AbortController().signal);
      assert(grant?.mfaVerified);
      return grant.authority;
    }
    const tenant = await signIn('tenant');
    const operationId = randomUUID();
    const input = { batchRef: randomUUID(), source: { kind: 'INDIVIDUAL',
      employee: { name: 'Mira Rao', employeeNumber: 'SYN-01', workEmail: 'mira@example.invalid' } } };
    const command = { domain: domain.name, operation: 'importEmployees', authority: tenant, operationId, input,
      tenant: tenant.tenant, campus: tenant.campus, correlationId: randomUUID() };
    const denied = createPostgresService(options, { pool, key, verify: () => false });
    await assert.rejects(denied.dispatch(command), { code: 'FORBIDDEN' });
    const receipt = (a: Authority, id: string) =>
      lookupCommittedReceipt(persistence(), a, 'importEmployees', id, 'status');
    assert.equal(await receipt(tenant, operationId), 'PENDING');
    pool = await restart();
    const renewed = await signIn('tenant');
    assert.notEqual(renewed.sessionId, tenant.sessionId);
    assert.equal(await receipt(renewed, operationId), 'PENDING');
    assert.deepEqual(await recovery().status(renewed, operationId), { status: 'PENDING' });
    const admin = await signIn('admin');
    const forbidden = { code: 'FORBIDDEN' };
    const audit = (actor: Authority, id: string) =>
      withRecords(pool, actor, domain.name, key, async records => (await records.client.query(
        'SELECT action, before_state, after_state, reason FROM audit WHERE request_id=$1', [id],
      )).rows);

    await t.test('fresh authorization is required inside the writer and at commit', async () => {
      for (const change of [{ principal: 'other' }, { grantId: 'other' }, { grantVersion: 2 },
        { campus: 'other' }, { tenant: 'other', resource: 'other' }, { resource: 'other' },
        { sessionId: admin.sessionId }, { shiftId: 'other' }, { permissions: [] }]) {
        const actor = { ...renewed, ...change };
        await assert.rejects(recovery().request(actor, operationId), forbidden);
        await assert.rejects(recovery().status(actor, operationId), forbidden);
      }
      await assert.rejects(recovery().request(admin, operationId), forbidden);
      await assert.rejects(recovery().list(renewed), forbidden);
      await assert.rejects(recovery().list({ ...admin, sessionId: renewed.sessionId }), forbidden);
      await assert.rejects(recovery().request(renewed, operationId.slice(-8)), { code: 'INVALID_INPUT' });
      let checks = 0;
      const stale = importRecovery(options, { pool, key, verify: () => ++checks < 3 });
      await assert.rejects(stale.request(renewed, operationId), forbidden);
      assert.equal(checks, 3);
      assert.deepEqual(await recovery().list(admin), { cases: [] });
      assert.deepEqual(await recovery().status(renewed, operationId), { status: 'PENDING' });
    });

    const openedAt = new Date(now).toISOString();
    const [first, second] = await Promise.all([
      recovery().request(renewed, operationId), recovery().request(tenant, operationId),
    ]);
    assert.deepEqual(first, second);
    const { caseId } = first;
    assert(importReview.handover.safeParse(first).success);
    const accepted = { caseId, suffix: operationId.slice(-8), openedAt, receipt: 'PENDING', acceptedAt: openedAt };
    await t.test('one encrypted request, one audit entry and no disclosure to an unrelated operation', async () => {
      const queue = { cases: [{ caseId, suffix: operationId.slice(-8), openedAt, receipt: 'PENDING' }] };
      assert.deepEqual(await recovery().list(admin), queue);
      assert.deepEqual(await recovery().status(renewed, operationId), { status: 'PENDING', caseId });
      assert.deepEqual(await recovery().status(renewed, randomUUID().slice(0, -8) + operationId.slice(-8)),
        { status: 'PENDING' });
      assert.deepEqual(await audit(renewed, caseId), [{ action: domain.name + '.requestImportReview',
        before_state: null, after_state: 'REQUESTED', reason: 'PENDING' }]);
      await assert.rejects(recovery().accept(renewed, caseId), forbidden);
      await assert.rejects(recovery().accept({ ...admin, sessionId: renewed.sessionId }, caseId), forbidden);
      await assert.rejects(recovery().accept(admin, caseId.slice(-8)), { code: 'INVALID_INPUT' });
      await assert.rejects(recovery().accept(admin, randomUUID()), { code: 'NOT_FOUND' });
      let checks = 0;
      const stale = importRecovery(options, { pool, key, verify: () => ++checks < 3 });
      await assert.rejects(stale.accept(admin, caseId), forbidden);
      assert.deepEqual(await audit(admin, caseId), []);
      pool = await restart();
      assert.deepEqual(await recovery().list(admin), queue);
      assert.deepEqual(await recovery().status(renewed, operationId), { status: 'PENDING', caseId });
    });

    await t.test('a delayed import cannot create an effect or a rejection, before or after acceptance', async () => {
      await assert.rejects(service().dispatch(command), { code: 'UNKNOWN_OUTCOME' });
      assert.equal(await receipt(renewed, operationId), 'PENDING');
      const accept = () => recovery().accept(admin, caseId);
      assert.deepEqual(await Promise.all([accept(), accept()]), [first, first]);
      assert.deepEqual(await audit(admin, caseId), [{ action: domain.name + '.acceptImportReview',
        before_state: 'REQUESTED', after_state: 'TRANSFERRED', reason: 'PENDING' }]);
      assert.deepEqual(await recovery().list(admin), { cases: [], accepted: [accepted] });
      await assert.rejects(recovery().list({ ...admin, grantId: 'other' }), forbidden);
      assert.deepEqual(await recovery().request(renewed, operationId), first);
      assert.deepEqual(await recovery().status(renewed, operationId), { status: 'TRANSFERRED', caseId });
      await assert.rejects(service().dispatch({ ...command, authority: renewed }), { code: 'UNKNOWN_OUTCOME' });
      assert.equal(await receipt(renewed, operationId), 'PENDING');
      for (const change of [{ grantVersion: 2 }, { shiftId: 'replacement' }]) {
        const changed = { ...renewed, ...change };
        await assert.rejects(recovery().status(changed, operationId), forbidden);
        await withRecords(pool, changed, domain.name, key, async records => {
          assert.throws(() => checkImportDispatch(records, operationId), { code: 'UNKNOWN_OUTCOME' });
          assert.doesNotThrow(() => checkImportDispatch(records, randomUUID()));
        });
      }
      await withRecords(pool, renewed, domain.name, key, async records => {
        assert.equal(records.map('batches').size, 0);
        assert.equal(records.map('importRows').size, 0);
        assert.equal(records.map('importReviewCases').size, 1);
        type Actor = Omit<Authority, 'permissions'>;
        const [row] = records.map<string, { id: string; requestedBy: Actor; accepted: { by: Actor } }>(
          'importReviewCases').values();
        assert.equal(row.id, operationId);
        assert.equal(row.requestedBy.principal, renewed.principal);
        assert.equal(row.requestedBy.grantId, renewed.grantId);
        assert.equal(row.requestedBy.grantVersion, renewed.grantVersion);
        assert.equal(row.accepted.by.grantId, admin.grantId);
        assert.notEqual(row.accepted.by.sessionId, row.requestedBy.sessionId);
        assert.doesNotMatch(JSON.stringify(row), /Mira|example\.invalid|employeeNumber|permissions|token|password/i);
      });
    });

    await t.test('expired references still require the exact audited case, even for definitive receipts', async () => {
      const id = randomUUID();
      const fresh = { ...command, operationId: id, authority: renewed, input: { ...input, batchRef: randomUUID() } };
      const batch = domain.operations.importEmployees.output.parse(await service().dispatch(fresh));
      assert.equal(batch.state, 'REVIEW');
      assert.equal(batch.ready, 1);
      assert.equal(batch.issues, 0);
      const rejected = randomUUID();
      await assert.rejects(service().dispatch({ ...fresh, operationId: rejected }), { code: 'CONFLICT' });
      now += 86_400_001;
      pool = await restart();
      await assert.rejects(recovery().status(renewed, id), forbidden);
      const next = await signIn('tenant');
      const reviewer = await signIn('admin');
      assert.deepEqual(await recovery().list(reviewer), { cases: [], accepted: [accepted] });
      assert.deepEqual(await recovery().accept(reviewer, caseId), first);
      assert.deepEqual(await recovery().status(next, operationId), { status: 'TRANSFERRED', caseId });
      assert.deepEqual(await recovery().status(next, id), { status: 'CONFIRMED', importRef: batch.importId });
      assert.deepEqual(await recovery().status(next, rejected), { status: 'REJECTED' });
      const confirmedCase = await recovery().request(next, id);
      const refusedCase = await recovery().request(next, rejected);
      const requestedAt = new Date(now).toISOString();
      assert.deepEqual((await recovery().list(reviewer)).cases.map(row => row.receipt), ['CONFIRMED', 'REJECTED']);
      now += 1_000;
      await recovery().accept(reviewer, confirmedCase.caseId);
      const confirmedAt = new Date(now).toISOString();
      assert.deepEqual(await recovery().status(next, id), { status: 'TRANSFERRED', importRef: batch.importId, ...confirmedCase });
      assert.deepEqual(await recovery().status(next, rejected), { status: 'REJECTED', ...refusedCase });
      now += 1_000;
      await recovery().accept(reviewer, refusedCase.caseId);
      assert.deepEqual(await recovery().list(reviewer), { cases: [], accepted: [
        { ...refusedCase, suffix: rejected.slice(-8), openedAt: requestedAt,
          receipt: 'REJECTED', acceptedAt: new Date(now).toISOString() },
        { ...confirmedCase, suffix: id.slice(-8), openedAt: requestedAt,
          receipt: 'CONFIRMED', acceptedAt: confirmedAt },
        accepted,
      ] });
      assert.deepEqual(await recovery().status(next, rejected), { status: 'TRANSFERRED', ...refusedCase });
      assert.equal(await receipt(next, id), 'CONFIRMED');
      assert.equal(await receipt(next, rejected), 'REJECTED');
      await withRecords(pool, next, domain.name, key, async records => {
        assert.equal(records.map('batches').size, 1);
        assert.equal(records.map('invitations').size, 0);
      });
    });

    await t.test('the same S01 lock serializes custody and dispatch in either order', async () => {
      const actor = await signIn('tenant');
      const reviewer = await signIn('admin');
      const missing = randomUUID();
      // Start the competing transaction at the first writer's final verifier,
      // while it still holds the repository lock and before COMMIT.
      let late: Promise<void> | undefined;
      let checks = 0;
      const support = importRecovery(options, { pool, key, verify() {
        if (++checks === 3) late = assert.rejects(service().dispatch({
          ...command, authority: actor, operationId: missing,
        }), { code: 'UNKNOWN_OUTCOME' });
        return true;
      } });
      const open = await support.request(actor, missing);
      assert(late);
      await late;
      assert.equal(await receipt(actor, missing), 'PENDING');
      await recovery().accept(reviewer, open.caseId);

      const confirmed = randomUUID();
      let competing: Promise<{ caseId: string }> | undefined;
      checks = 0;
      const writer = createPostgresService(options, { pool, key, verify() {
        if (++checks === 3) competing = recovery().request(actor, confirmed);
        return true;
      } });
      const result = domain.operations.importEmployees.output.parse(await writer.dispatch({
        ...command, authority: actor, operationId: confirmed,
        input: { ...input, batchRef: randomUUID() },
      }));
      assert(competing);
      const review = await competing;
      assert.deepEqual(await recovery().status(actor, confirmed),
        { status: 'CONFIRMED', importRef: result.importId, ...review });
      assert.deepEqual((await recovery().list(reviewer)).cases.map(row => row.receipt), ['CONFIRMED']);
      await recovery().accept(reviewer, review.caseId);
      assert.deepEqual(await recovery().status(actor, confirmed),
        { status: 'TRANSFERRED', importRef: result.importId, ...review });

      // Inject a projection pointing at a different real batch in this disposable
      // database. An authenticated success receipt must still match its exact result.
      await withRecords(pool, actor, domain.name, key, async records => {
        const batches = [...records.map<string, { importId: string }>('batches').values()];
        assert.equal(batches.length, 2);
        const other = batches.find(row => row.importId !== result.importId);
        assert(other);
        const outcomes = records.map<string, Map<string, { resultRef: string }>>('outcomes');
        const outcome = outcomes.get(identityOutcomeKey(actor, confirmed))?.get('importEmployees');
        assert(outcome);
        outcome.resultRef = other.importId;
      });
      assert.equal(await receipt(actor, confirmed), 'CONFIRMED');
      await assert.rejects(recovery().status(actor, confirmed), { code: 'UNAVAILABLE' });
      await assert.rejects(recovery().request(actor, confirmed), { code: 'UNAVAILABLE' });
    });

    await t.test('S01 expiry at commit rolls back a case even if host authorization remains current', async () => {
      const actor = await signIn('tenant');
      const id = randomUUID();
      let checks = 0;
      const stale = importRecovery(options, { pool, key, verify() {
        if (++checks === 3) now += 16 * 60_000;
        return true;
      } });
      await assert.rejects(stale.request(actor, id), forbidden);
      assert.deepEqual(await recovery().status(await signIn('tenant'), id), { status: 'PENDING' });
      const queue = await recovery().list(await signIn('admin'));
      assert.deepEqual(queue.cases, []);
      assert.equal(queue.accepted?.length, 5);
    });
  });
});
