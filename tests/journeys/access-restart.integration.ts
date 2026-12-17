// W-01, W-02, PRD-42 • node_modules/.bin/tsx tests/journeys/access-restart.integration.ts
// Hold the signed SDK sessions and their validators across cold S01 and S03 connections.
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { operations, type Authority, type Input } from '@rmz/contracts';
import { domain as access } from '@rmz/contracts/access-and-safety';
import { domain as identity } from '@rmz/contracts/identity-and-tenancy';
import { createApiClient, type ApiClient } from '../../packages/api-clients/src/index.ts';
import { createAuthorizer, createTokenIssuer, type GrantRecord } from '../../packages/auth-rbac/src/index.ts';
import { createPublisher, type Event } from '../../packages/events/src/index.ts';
import { createPostgresService as createAccess, type Entitlement } from '../../services/access-and-safety/src/index.ts';
import { buildGateway } from '../../services/api-edge-bff/src/index.ts';
import {
  createAdminPasswordVerifier, createPostgresService as createIdentity, type Options,
} from '../../services/identity-and-tenancy/src/index.ts';
import { withDatabases } from '../postgres/harness.ts';
import { localClient } from './local-sdk.ts';

const site = { tenant: 'tenant-a', campus: 'campus-a' };
const gate = 'gate-a';
const duty = {
  assignmentRef: 'assignment-a', operatorRef: 'operator-a', targetRole: 'guard', resourceId: gate,
  startsAt: '1970-01-01T00:00:00Z', endsAt: '1970-01-01T08:00:00Z',
} as const;
const now = () => 59_000; // Public RFC 6238 SHA-256 test vector. Freeze expiry throughout the revocation test.
const expiresAt = new Date(now() + 60_000).toISOString();
const command = () => ({ idempotencyKey: randomUUID() });
const denied = { status: 403, code: 'FORBIDDEN' };
const signal = new AbortController().signal;
const worker = (role: string, resource: string, permission: string): Authority => ({
  ...site, principal: randomUUID(), role, resource, sessionId: randomUUID(), grantId: randomUUID(),
  grantVersion: 1, permissions: [permission],
});

void withDatabases([identity.name, access.name], async db => {
  const identityKey = randomBytes(32);
  const accessKey = randomBytes(32);
  const password = randomBytes(32).toString('base64url');
  const queue = worker('identity-reconciler', site.tenant, 'identity-and-tenancy.invitations');
  const publisher = worker('outbox-publisher', site.tenant, 'events.publish');
  const subscriber = worker('access-worker', site.campus, 'access-and-safety.consumeIdentity');
  const messages = new Map<string, { uid: string; otp: string }>();
  const completed = new Map<string, GrantRecord[]>();
  const sessions = new Map<string, Authority>();
  const observations = new Map<string, { sessionId: string; input: Input<'validateCampusPass'> }>();
  const policy = [operations.issueCampusCredential.permission, operations.listMyCampusEntries.permission] as const;
  const options: Options = {
    clock: now,
    accounts: [{
      uid: 'admin', grants: [{ tenantId: site.tenant, campusId: site.campus, resourceId: site.tenant, role: 'site-admin', level: 3 }],
      totpSecret: Buffer.from('12345678901234567890123456789012'), passwordVerifier: await createAdminPasswordVerifier(password),
    }],
    employeeGrantPolicy: [{ ...site, minimumLevel: 1, permissions: policy }],
    assignments: [{ ...site, ...duty, uid: 'guard-a', level: 2, permissions: [operations.validateCampusPass.permission] }],
    sendOtp: ({ challengeId, uid, otp }) => { messages.set(challengeId, { uid, otp }); },
    onSession: (records, completion) => { completed.set(completion.operationId, records); },
  };

  function connectIdentity() {
    return createIdentity(options, {
      pool: db[identity.name].pool, key: identityKey,
      // Upstream proof only. S01 resolves its own current grants inside the transaction.
      // Calling its writer from this verifier would recursively lock the same records.
      verify: (actor, permission) => actor.tenant === site.tenant && actor.campus === site.campus
        && actor.permissions.includes(permission) && (
          (actor.role === 'bootstrap' && permission === operations.requestOtp.permission)
          || isDeepStrictEqual(actor, queue) || isDeepStrictEqual(sessions.get(actor.sessionId), actor)
        ),
    });
  }
  let directory = connectIdentity();
  const restart = async () => {
    await Promise.all([db[identity.name].restart(), db[access.name].restart()]);
    directory = connectIdentity();
  };
  const current = async (actor: Authority) => {
    const record = await directory.writer(actor, signal);
    return record && isDeepStrictEqual(record.authority, actor) ? record.authority : undefined;
  };
  let dutyId: string | undefined;
  let eligibilityChecks = 0;
  async function connectAccess() {
    // Local synchronous policy projections are built per call from committed S01 records.
    const live = new Map<string, Authority>();
    for (const actor of sessions.values()) {
      if (actor.role !== 'employee' && actor.role !== 'guard') continue;
      const found = await current(actor);
      if (found) live.set(actor.sessionId, found);
    }
    const employee = (actor: Authority): Entitlement => ({
      ...site, kind: 'EMPLOYEE', holder: actor.principal, employmentId: actor.resource,
      entitlementId: actor.grantId, version: actor.grantVersion, expiresAt,
    });
    let checked: Authority | undefined;
    return createAccess({
      now, sites: [{
        ...site, teamId: 'security-a', escalationMs: 30_000, locationMaxAgeMs: 60_000, rounds: [],
        readers: [{ readerId: gate, principal: 'synthetic-reader', status: 'LIVE', purpose: 'GATE' }],
        duties: dutyId ? [{ dutyId: duty.assignmentRef, principal: 'guard-a', shiftId: dutyId, zoneId: gate }] : [],
      }],
      active: (actor, operation) => isDeepStrictEqual(live.get(actor.sessionId), actor)
        && actor.permissions.includes(access.name + '.' + operation),
      onDuty: (scope, assignment) => scope.tenant === site.tenant && scope.campus === site.campus
        && [...live.values()].some(a => a.role === 'guard' && a.resource === assignment.zoneId
          && a.principal === assignment.principal && a.shiftId === assignment.shiftId),
      entitlement: actor => actor.role === 'employee' && isDeepStrictEqual(live.get(actor.sessionId), actor)
        ? employee(actor) : undefined,
      eligible: subject => {
        eligibilityChecks++;
        checked = [...live.values()].find(a => a.role === 'employee' && isDeepStrictEqual(employee(a), subject));
        return !!checked;
      },
      provision: () => ({ credentialId: randomUUID(), presentationRef: randomUUID(), expiresAt }),
      verifyScan: (actor, input) => {
        const seen = observations.get(input.scanId);
        return seen?.sessionId === actor.sessionId && isDeepStrictEqual(seen.input, input);
      },
    }, {
      pool: db[access.name].pool, key: accessKey,
      verify: async (actor, permission) => {
        if (isDeepStrictEqual(actor, subscriber)) return permission === subscriber.permissions[0];
        const fresh = await current(actor);
        return !!fresh?.permissions.includes(permission) && (!checked || !!await current(checked));
      },
    });
  }

  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const window = { kid: 'journey', notBeforeMs: 0, signUntilMs: 600_000, verifyUntilMs: 900_000 };
  const realm = { issuer: 'test-identity', audience: 'test-gateway', now };
  const sign = createTokenIssuer({ ...realm, key: { ...window, privateKey } });
  let cacheReads = 0;
  let writerReads = 0;
  const authorizer = createAuthorizer({
    ...realm, keys: [{ ...window, publicKey }],
    cache: async () => { cacheReads++; return 1; }, // Deliberately stale after revocation.
    writer: (binding, abort) => { writerReads++; return directory.writer(binding, abort); },
  });
  const app = buildGateway({
    domains: [identity, access], verify: authorizer,
    authorizeResource: async ({ authority: actor, operation, input }) => {
      if (!isDeepStrictEqual(actor, sessions.get(actor.sessionId))) return false;
      if (actor.role === 'site-admin') return actor.resource === site.tenant
        && ['importEmployees', 'getEmployeeImport', 'confirmEmployeeImport', 'assignOperatorDuty', 'revokeGrant'].includes(operation);
      if (actor.role === 'guard') return operation === 'validateCampusPass' && actor.resource === input.readerId
        && actor.shiftId === dutyId;
      return actor.role === 'employee' && (operation === 'issueCampusCredential' || operation === 'listMyCampusEntries');
    },
    dispatch: {
      [identity.name]: call => directory.dispatch(call),
      [access.name]: async call => (await connectAccess()).dispatch(call),
    },
  });
  const bootstrap = createApiClient({
    bootstrap: site,
    transport: async ({ method, path, headers, body, bootstrap }) => {
      assert.ok(bootstrap && !headers.authorization);
      const reply = await app.inject({ method, url: path, headers, payload: body });
      return { status: reply.statusCode, headers: { 'x-correlation-id': String(reply.headers['x-correlation-id']) }, body: reply.json() };
    },
  });
  const clients: ApiClient[] = [bootstrap];
  async function signIn(uid: string, target: Input<'requestOtp'>['target']) {
    const { challengeId } = await bootstrap.call('requestOtp', { target }, command());
    const message = messages.get(challengeId);
    messages.delete(challengeId);
    assert.ok(message && message.uid === uid, 'Expected private synthetic OTP delivery');
    if (uid === 'admin') await restart();
    const factor = { challengeId, otp: message.otp };
    const proof: Input<'verifySignIn'>['proof'] = uid === 'admin'
      ? { ...factor, kind: 'ADMIN', password, totp: '46119246' } : { ...factor, kind: 'OTP' };
    const request = command();
    const { result } = await bootstrap.call('verifySignIn', { proof }, request);
    assert.equal(result.state, 'SIGNED_IN');
    const records = completed.get(request.idempotencyKey);
    completed.delete(request.idempotencyKey);
    assert.ok(records && records.length === 1);
    const [record] = records;
    const actor = record.authority;
    assert.equal(actor.principal, uid);
    assert.equal(actor.sessionId, result.sessionId);
    assert.equal(record.mfaVerified, uid === 'admin');
    sessions.set(actor.sessionId, actor);
    const trace: NonNullable<Parameters<typeof localClient>[4]> = { disconnected: new Map(), notReceived: new Map(), responses: [] };
    const sdk = localClient(app, actor, sign(record), undefined, trace);
    clients.push(sdk);
    return { sdk, actor, trace };
  }

  try {
    const admin = await signIn('admin', { kind: 'ACCOUNT', uid: 'admin' });
    const assignment = await admin.sdk.call('assignOperatorDuty', duty, command());
    dutyId = assignment.shiftId;
    assert.ok(dutyId);
    const guard = await signIn('guard-a', { kind: 'ACCOUNT', uid: 'guard-a' });
    assert.equal(guard.actor.shiftId, dutyId);
    const rows = ['one', 'two'].map(id => ({ name: 'Synthetic ' + id, employeeNumber: id, workEmail: id + '@example.invalid' }));
    const batch = await admin.sdk.call('importEmployees', { batchRef: randomUUID(), source: { kind: 'BULK', rows } }, command());
    const confirmed = await admin.sdk.call('confirmEmployeeImport', { id: batch.importId, expectedVersion: batch.version }, command());
    assert.equal(confirmed.invitationsQueued, 2);
    await restart();
    const imported = await admin.sdk.call('getEmployeeImport', { id: batch.importId });
    const invitations = await directory.run(queue, queue.permissions[0], service => service.invitations());
    assert.equal(invitations.length, 2);
    const onboard = (invite: typeof invitations[number]) =>
      signIn(invite.uid, { kind: 'INVITATION', invitationId: invite.invitationId });
    const first = await onboard(invitations[0]);
    const other = await onboard(invitations[1]);
    assert.deepEqual(new Set([first.actor.resource, other.actor.resource]), new Set(imported.rows.map(r => r.employmentId)));
    const history = (user: typeof first, previous?: unknown) => user.sdk.call('listMyCampusEntries', {}, { previous });
    const issue = (user: typeof first) => user.sdk.call('issueCampusCredential', {
      issuanceId: randomUUID(), medium: 'ROTATING_QR',
    }, command());
    const scan = (presentationRef: string) => {
      const input = { scanId: randomUUID(), readerId: gate, presentationRef };
      observations.set(input.scanId, { sessionId: guard.actor.sessionId, input });
      return guard.sdk.call('validateCampusPass', input, command()).finally(() => observations.delete(input.scanId));
    };
    const prior = await history(first);
    const control = await history(other);
    const pending = await issue(first);
    const old = await issue(first);
    const valid = await issue(other);
    await restart();
    assert.equal(await history(first, prior), prior);
    assert.equal(first.trace.responses.at(-1)?.status, 304);
    const revoked = await admin.sdk.call('revokeGrant', { id: first.actor.grantId, expectedVersion: first.actor.grantVersion }, command());
    assert.equal(revoked.localAccess, 'DENIED');
    await restart();
    assert.equal(await directory.writer(first.actor, signal), null);
    const before = [cacheReads, writerReads];
    await assert.rejects(history(first, prior), denied);
    assert.deepEqual([cacheReads, writerReads], before.map(n => n + 1));
    assert.equal(first.trace.responses.at(-1)?.conditional, true);
    assert.equal(first.trace.responses.at(-1)?.status, 403);
    await assert.rejects(issue(first), denied);

    // A held credential fails the live employment check even before the event is delivered.
    const checks = eligibilityChecks;
    await assert.rejects(scan(pending.presentationRef), denied);
    assert.ok(eligibilityChecks > checks);
    const sender = createPublisher({
      pool: db[identity.name].pool, service: identity.name,
      verify: async (actor, permission) => permission === 'events.publish' && isDeepStrictEqual(actor, publisher),
    });
    const consume = async (event: Event) => (await connectAccess()).run(subscriber, subscriber.permissions[0],
      service => service.consumeIdentity(site, event));
    let delivered: Event | undefined;
    let failure: unknown;
    const published = await sender.publishNext(publisher, async event => {
      try {
        assert.equal(event.type, 'identity.grant.revoked');
        assert.equal(event.subject, first.actor.grantId);
        assert.equal(event.data.principalId, first.actor.principal);
        assert.equal(await consume(event), 2);
        delivered = event;
        return 'ACK';
      } catch (error) { failure = error; throw error; }
    });
    if (failure) throw failure;
    assert.equal(published, 'PUBLISHED');
    assert.ok(delivered);
    await restart();
    assert.equal(await consume(delivered), 0);
    const after = eligibilityChecks;
    await assert.rejects(scan(old.presentationRef), denied);
    assert.equal(eligibilityChecks, after); // S03 already holds the revocation after restart.
    assert.equal(await history(other, control), control);
    assert.equal(other.trace.responses.at(-1)?.status, 304);
    assert.equal((await scan(valid.presentationRef)).kind, 'EMPLOYEE');
    assert.equal((await scan((await issue(other)).presentationRef)).purpose, 'GATE');
    console.log('PASS W-01/W-02 S01 → gateway → S03. MFA, two imported employees and active guard. Conditional 304 became 403, stale passes denied before and after revocation delivery, control employee retained access.');
  } finally {
    clients.forEach(client => client.close());
    await app.close();
  }
});
