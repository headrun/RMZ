import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import Fastify from 'fastify';
import type { Input, Output } from '@rmz/contracts';
import { domain } from '@rmz/contracts/identity-and-tenancy';
import { createAdminPasswordVerifier, createPostgresService } from '../../../services/identity-and-tenancy/src/index.ts';
import { withDatabase } from '../../../tests/postgres/harness.ts';
import { withPilotDatabase } from '../auth/fixture.ts';
import { pilotCsrf, registerPilotAuth, type CodeMessage, type PilotAuthOptions } from '../auth/index.ts';
import { createPilotStore } from '../auth/store.ts';
import { adminBinding, identityOptions, setupIdentity } from '../identity/index.ts';
import { dutyAssignment, staffGrants } from '../runtime/grants.ts';
import { staffResult, staffRoster, staffSlots } from './contracts.ts';
import { activeStaff, activeStaffAtWriter, activeStaffByPrincipal, registerStaffRoutes, staffDirectory } from './index.ts';
import { dutiesConflict } from './registry.ts';

const origin = 'https://rmz.headrun.ai';
const path = '/_auth/admin/staff';
const owner = 'synthetic-pilot-owner@headrun.com';
const employee = 'synthetic-pilot-operator@headrun.com';
const second = 'synthetic-pilot-relief@headrun.com';
const ip = '127.0.0.1';
const guard = 'pilot-guard-gate-a';
const portals = { customer: 'employee', admin: 'site-admin', tenant: 'tenant-admin', security: 'guard',
  facilities: 'facilities', partner: 'outlet', 'front-office': 'reception', 'parking-valet': 'parking',
  'delivery-runner': 'runner' };

test('only the same complete Guard and Parking identity may overlap across staffed stations', () => {
  const person = { principal: randomUUID(), employmentId: randomUUID() };
  const peer = { principal: randomUUID(), employmentId: randomUUID() };
  const pair = new Set([guard, 'pilot-parking-parking-a']);
  for (const first of staffSlots) for (const second of staffSlots) {
    const a = { ...person, ...first };
    const b = { ...person, ...second };
    const allowed = pair.has(first.slotId) && pair.has(second.slotId) && first.slotId !== second.slotId;
    assert.equal(dutiesConflict(a, b), !allowed);
    assert.equal(dutiesConflict(a, { ...b, principal: peer.principal }), true);
    assert.equal(dutiesConflict(a, { ...b, employmentId: peer.employmentId }), true);
    assert.equal(dutiesConflict(a, { ...peer, ...second }), first.slotId === second.slotId);
  }
});

test('private staff registry uses the active account, assigned member, fresh factor and durable duty revision', async t => {
  // Two independent, restricted PostgreSQL writers. All mail is captured in memory.
  const secret = randomBytes(32).toString('hex');
  const key = randomBytes(32);
  const password = randomBytes(32).toString('base64url');
  const totpSecret = randomBytes(32);
  let clock = Date.now();
  function step() {
    clock += 30_000;
    const count = Buffer.alloc(8);
    count.writeBigUInt64BE(BigInt(Math.floor(clock / 30_000)));
    const mac = createHmac('sha256', totpSecret).update(count).digest();
    return String((mac.readUInt32BE(mac[31] & 15) & 0x7fffffff) % 100_000_000).padStart(8, '0');
  }
  const config = { ...identityOptions({ totpSecret, passwordVerifier: await createAdminPasswordVerifier(password) },
    'headrun.com'), clock: () => clock };
  await withDatabase(domain.name, async (identityPool, restart) => withPilotDatabase(async (pool, inspect, reopen) => {
    // Keep the membership start in the host writer's past while advancing
    // the synthetic authenticator once per fresh administrator action.
    clock = Date.now() - 65_000;
    const sent: CodeMessage[] = [];
    async function start() {
      const identity = await setupIdentity(config, { pool: identityPool, key });
      const options: PilotAuthOptions = { identity, portals, pool, secret, email: owner, memberDomain: 'headrun.com',
        staffEnabled: true, sendCode: async message => { sent.push(message); } };
      const app = Fastify();
      const auth = registerPilotAuth(app, options);
      registerStaffRoutes(app, auth, options);
      return { app, members: identity.members!, store: createPilotStore(options, origin), auth };
    }
    let { app, members, store, auth } = await start();
    const current = (portal: string, credential: string, discover = false) =>
      store.current(portal, credential, false, undefined, new Map([[portal, credential]]), discover);
    async function challenge(portal: string, email: string, intent: 'register' | 'login' = 'login') {
      const { browser, deliver } = await store.reserve(portal, email, intent, undefined, ip);
      assert(deliver, portal + ' challenge suppressed');
      await deliver();
      const message = sent.pop()!;
      assert.equal(message.portal, portal);
      assert.equal(message.to, email);
      if (email !== owner && portal !== 'customer') assert.match(message.staffGrantId!, /^staff-[0-9a-f]{64}$/);
      return () => store.verify(portal, browser, { code: message.code,
        ...(['admin', 'tenant'].includes(portal) && { password, totp: step() }) }, ip, new Map());
    }
    async function login(portal: string, email: string, intent?: 'register' | 'login') {
      const credential = await (await challenge(portal, email, intent))();
      assert(typeof credential === 'string', portal + ' login failed');
      const session = await current(portal, credential);
      assert(session);
      return { session, credential };
    }
    try {
      await login('customer', owner, 'register');
      const tenant = await login('tenant', owner);
      const hr = adminBinding('tenant', tenant.session.sessionId);
      async function run<K extends keyof typeof domain.operations>(operation: K, input: Input<K>) {
        const service = createPostgresService(config, { pool: identityPool, key,
          verify: (actor, permission) => actor.sessionId === hr.sessionId && actor.permissions.includes(permission) });
        return await service.dispatch({ domain: domain.name, tenant: hr.tenant, campus: hr.campus, operation, input,
          authority: { ...hr, permissions: [domain.operations[operation].permission] },
          correlationId: randomUUID(), operationId: randomUUID() }) as Output<K>;
      }
      async function provision(source: Input<'importEmployees'>['source']) {
        const batch = await run('importEmployees', { batchRef: randomUUID(), source });
        assert.equal(batch.issues, 0);
        const id = batch.importId;
        await run('confirmEmployeeImport', { id, expectedVersion: batch.version });
        return (await run('getEmployeeImport', { id })).rows.map(row => row.employmentId!);
      }
      const [ownerId, employmentId, otherId] = await provision({ kind: 'BULK',
        rows: [owner, employee, second].map((workEmail, i) =>
          ({ name: 'Synthetic', employeeNumber: 'STAFF-0' + i, workEmail })) });
      const [contactless] = await provision({ kind: 'CODES', count: 1 });
      const admin = await login('admin', owner);
      const customer = await login('customer', employee);
      const principal = customer.session.principal;
      const headers = {
        cookie: '__Host-rmz-session-admin=' + admin.credential, 'x-rmz-session-id': admin.session.sessionId,
        'x-rmz-grant-id': 'pilot-site-admin-headrun', 'x-csrf-token': pilotCsrf(secret, admin.session),
      };
      const get = (suffix = '', override: Record<string, string> = {}) =>
        app.inject({ url: path + suffix, headers: { ...headers, ...override } });
      const post = (payload: Record<string, unknown>, override: Record<string, string> = {}) =>
        app.inject({ method: 'POST', url: path, headers: { ...headers, origin, ...override }, payload });
      const assign = (expectedRevision = 0) => ({
        slotId: guard, operationId: randomUUID(), action: 'ASSIGN', employmentId, expectedRevision,
        startsAt: new Date(Date.now() - 1_000).toISOString(), endsAt: new Date(Date.now() + 3_600_000).toISOString(),
      });
      const revoke = (expectedRevision: number) => ({
        slotId: guard, operationId: randomUUID(), action: 'REVOKE', expectedRevision, totp: step(),
      });
      const before = assign();
      await t.test('admin cookie, grant, origin, CSRF and fresh MFA are independent of directory membership', async () => {
        const initial = await get();
        assert.equal(initial.statusCode, 200, initial.body);
        assert.match(String(initial.headers['cache-control']), /no-store/);
        const roster = staffRoster.parse(initial.json());
        assert.equal(roster.slots.length, staffSlots.length);
        assert(roster.slots.every(slot => slot.revision === 0 && !slot.assignment));
        for (const slot of roster.slots) {
          const authority = dutyAssignment(slot.slotId);
          assert(authority?.shiftId && authority.role === slot.role && authority.resource === slot.resource);
        }
        assert.deepEqual(roster.members.map(m => m.employmentId).sort(), [employmentId, otherId].sort());
        assert(!initial.body.includes('@') && !initial.body.includes(principal));
        assert.equal((await get('', { cookie: '__Host-rmz-session-tenant=' + tenant.credential })).statusCode, 401);
        assert.equal((await get('', { 'x-rmz-session-id': randomUUID() })).statusCode, 401);
        assert.equal((await get('', { 'x-rmz-grant-id': 'pilot-tenant-admin-headrun' })).statusCode, 403);
        assert.equal((await get('', { 'x-csrf-token': 'x'.repeat(43) })).statusCode, 403);
        assert.equal((await get('?role=admin')).statusCode, 400);
        const proof = { ...before, totp: step() };
        assert.equal((await post(proof, { origin: 'https://elsewhere.invalid' })).statusCode, 403);
        assert.equal((await post(proof, { 'sec-fetch-site': 'cross-site' })).statusCode, 403);
        assert.equal((await post({ ...proof, principal })).statusCode, 400);
        assert.equal((await post({ ...proof, slotId: 'pilot-site-admin-headrun' })).statusCode, 400);
        assert.equal((await post({ ...proof, endsAt: new Date(Date.now() + 13 * 3_600_000).toISOString() })).statusCode, 400);
        assert.equal((await post({ ...proof, employmentId: ownerId })).statusCode, 403);
        assert.equal((await post(proof)).statusCode, 403, 'a refused assignment still consumes its step');
        assert.equal((await post({ ...proof, employmentId: contactless, totp: step() })).statusCode, 403);
        assert.equal((await post({ ...proof, employmentId: randomUUID(), totp: step() })).statusCode, 403);
        assert.equal((await post({ ...proof, startsAt: new Date(Date.now() - 60_000).toISOString(),
          endsAt: new Date(Date.now() - 1_000).toISOString(), totp: step() })).statusCode, 400);
        assert.equal((await get('/' + before.operationId)).statusCode, 404);
        assert.equal((await store.reserve('security', employee, 'login', undefined, ip)).deliver, undefined);
        assert.equal((await inspect.query('SELECT * FROM pilot_auth.staff_assignments')).rowCount, 0);
      });
      const input = { ...before, totp: step() };
      const writes = await Promise.all([post(input), post(input)]);
      assert.deepEqual(writes.map(response => response.statusCode).sort(), [200, 403]);
      const receipt = staffResult.parse(writes.find(response => response.statusCode === 200)!.json());
      assert.deepEqual(receipt, { ok: true, action: 'ASSIGN', slotId: guard, revision: 1, operationId: before.operationId });
      const original = await activeStaff(pool, members, employmentId, 'security');
      assert(original);
      assert.equal(original.principal, principal);
      await t.test('only one operator, duty and time window qualify, with a separate sign-in', async () => {
        assert.equal((await post({ ...assign(), employmentId: otherId, totp: step() })).statusCode, 409);
        assert.equal((await post({ ...assign(1), employmentId: otherId, totp: step() })).statusCode, 409);
        assert.equal((await post({ ...assign(), slotId: 'pilot-facilities-tower-a', totp: step() })).statusCode, 409);
        assert.equal((await activeStaff(pool, members, otherId, 'security')), undefined);
        assert.equal((await activeStaff(pool, members, employmentId, 'admin')), undefined);
        assert.equal((await activeStaffByPrincipal(pool, members, principal, 'facilities')), undefined);
        assert.equal((await store.reserve('facilities', employee, 'login', undefined, ip)).deliver, undefined);
        const discovery = await current('customer', customer.credential, true);
        assert.deepEqual(discovery?.portals, ['customer', 'security']);
        assert.equal(discovery?.staff, undefined);
        assert.equal(await current('security', customer.credential), null);
        assert(await activeStaffAtWriter(pool, original));
        for (const forged of [{ principal: randomUUID() }, { revision: 2 }, { role: 'site-admin' },
          { employmentId: otherId }, { resource: 'gate-b' }, { endsAtMs: original.endsAtMs + 1 }]) {
          assert.equal(await activeStaffAtWriter(pool, { ...original, ...forged }), false);
        }
        const directory = await members.directory(new AbortController().signal);
        const member = directory.find(entry => entry.employmentId === employmentId)!;
        assert.deepEqual(await staffDirectory(pool, directory), [original]);
        for (const invalid of [{ tenant: 'other' }, { campus: 'other' }, { hasWorkEmail: false },
          { grantEndsAtMs: Date.now() - 10_000 }, { grantVersion: 2 }, { principal: randomUUID() }]) {
          assert.deepEqual(await staffDirectory(pool, [{ ...member, ...invalid }]), []);
        }
        assert.deepEqual(await staffDirectory(pool, [member, member]), []);
        await assert.rejects(activeStaffAtWriter(pool, original, AbortSignal.abort()), { name: 'AbortError' });
      });
      const operator = await login('security', employee);
      const session = operator.session;
      assert.deepEqual(session.staff, original);
      const employeeRecord = await members.current(principal, session.sessionId);
      const mapped = staffGrants(session, employeeRecord);
      assert.equal(mapped.length, 1);
      assert.deepEqual(mapped[0].authority, { ...dutyAssignment(guard, original), sessionId: session.sessionId });
      assert(!mapped[0].authority.permissions.includes(domain.operations.assignOperatorDuty.permission));
      assert.deepEqual(staffGrants({ ...session, portal: 'partner' }, employeeRecord), []);
      assert.deepEqual(staffGrants({ ...session, principal: customer.session.sessionId }, employeeRecord), []);
      assert.equal(await current('admin', operator.credential), null);
      await t.test('a separate Parking shift never grants valet custody or revokes Guard', async () => {
        const parking = 'pilot-parking-parking-a';
        const assignment = { ...assign(), slotId: parking, totp: step() };
        assert.equal((await post(assignment)).statusCode, 200);
        const both = await current('customer', customer.credential, true);
        assert.deepEqual(both?.portals, ['customer', 'security', 'parking-valet']);
        assert.equal((await post({ ...assign(), slotId: 'pilot-valet-parking-a', totp: step() })).statusCode, 409);
        assert.equal((await post({ ...assign(), slotId: 'pilot-reception-desk-a', totp: step() })).statusCode, 409);
        const attendant = await login('parking-valet', employee);
        assert.equal(attendant.session.staff?.slotId, parking);
        assert.equal(attendant.session.principal, session.principal);
        assert.notEqual(attendant.session.sessionId, session.sessionId);
        assert.equal(await current('security', attendant.credential), null);
        assert.equal(await current('parking-valet', operator.credential), null);
        assert.equal((await post({ ...revoke(1), slotId: parking })).statusCode, 200);
        assert.equal(await current('parking-valet', attendant.credential), null);
        assert.equal(await auth.currentBySessionId(attendant.session.sessionId, undefined, attendant.session), false);
        assert.deepEqual((await current('security', operator.credential))?.staff, original);
        assert(await auth.currentBySessionId(session.sessionId, undefined, session));
        assert.deepEqual((await current('customer', customer.credential, true))?.portals, ['customer', 'security']);
      });
      await app.close();
      pool = await reopen();
      identityPool = await restart();
      ({ app, members, store, auth } = await start());
      assert.deepEqual((await current('security', operator.credential))?.staff, original);
      assert.deepEqual((await get('/' + before.operationId)).json(), receipt);
      assert(await auth.currentBySessionId(session.sessionId, undefined, session));
      const staleProof = await challenge('security', employee);
      const revoked = revoke(1);
      const result = await post(revoked);
      assert.equal(result.statusCode, 200, result.body);
      assert.equal(await activeStaffAtWriter(pool, original), false);
      assert.equal(await current('security', operator.credential), null);
      assert.deepEqual((await current('customer', customer.credential, true))?.portals, ['customer']);
      assert.equal(await auth.currentBySessionId(session.sessionId, undefined, session), false);
      const replacement = { ...assign(2), totp: step() };
      assert.equal((await post(replacement)).statusCode, 200);
      assert.equal(await staleProof(), null, 'a prior revision cannot complete a pending challenge');
      assert.equal(await current('security', operator.credential), null, 'same-person reassignment cannot revive old sessions');
      assert.equal((await store.reserve('security', employee, 'login', undefined, ip)).deliver, undefined);
      // Advance the synthetic challenge past the normal resend cooldown.
      await inspect.query("UPDATE pilot_auth.challenges SET issued_at=now()-interval '61 seconds' WHERE portal='security'");
      const fresh = await login('security', employee);
      assert.equal(fresh.session.staff?.revision, 3);
      assert.notEqual(fresh.session.sessionId, session.sessionId);
      assert.deepEqual((await get('/' + before.operationId)).json(), receipt, 'historical lookup does not repeat an effect');
      assert.equal((await get('/' + before.operationId, { 'x-rmz-grant-id': 'pilot-tenant-admin-headrun' })).statusCode, 403);
      await run('offboardEmployee', { id: employmentId, expectedVersion: 1 });
      assert.equal(await current('security', fresh.credential), null);
      assert.equal(await activeStaffByPrincipal(pool, members, principal, 'security'), undefined);
      assert.equal((await post(revoke(3))).statusCode, 200, 'revocation remains possible after departure');
      const scheduled = { ...assign(4), employmentId: otherId, totp: step(),
        startsAt: new Date(Date.now() + 900_000).toISOString() };
      assert.equal((await post(scheduled)).statusCode, 200);
      assert.equal(await activeStaff(pool, members, otherId, 'security'), undefined);
      assert.equal((await post(revoke(5))).statusCode, 200);
      assert.equal((await post({ ...assign(6), operationId: before.operationId, employmentId: otherId, totp: step() }))
        .statusCode, 409, 'an operation ID cannot be reused after reassignment');
      const all = await inspect.query('SELECT * FROM pilot_auth.staff_assignments ORDER BY slot_id, revision');
      assert.deepEqual(all.rows.map(row => row.slot_id), [...Array(6).fill(guard), ...Array(2).fill('pilot-parking-parking-a')]);
      assert.deepEqual(all.rows.map(row => row.revoked), [false, true, false, true, false, true, false, true]);
      assert(all.rows.every(row => row.admin_session_id === admin.session.sessionId));
      assert(!JSON.stringify(all.rows).includes('@'));
      assert.equal((await pool.query('SELECT * FROM pilot_auth.staff_assignments')).rowCount, 0);
      await assert.rejects(pool.query('DELETE FROM pilot_auth.staff_assignments'), /permission denied/);
      await assert.rejects(pool.query('UPDATE pilot_auth.staff_assignments SET revoked=false'), /permission denied/);
      await inspect.query('UPDATE pilot_auth.accounts SET disabled=true');
      assert.equal((await post({ ...assign(6), employmentId: otherId, totp: step() })).statusCode, 401);
      assert.equal((await get('/' + before.operationId)).statusCode, 401);
    } finally { await app.close(); }
  }));
});
