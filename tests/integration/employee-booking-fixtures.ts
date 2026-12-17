import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { operations, type Authority, type Input } from '@rmz/contracts';
import { domain as identity } from '@rmz/contracts/identity-and-tenancy';
import { domain as bookings } from '@rmz/contracts/bookings';
import { createApiClient, type ApiClient } from '../../packages/api-clients/src/index.ts';
import { createAuthorizer, createTokenIssuer, type GrantRecord } from '../../packages/auth-rbac/src/index.ts';
import { employeeSignIn, openEmployee, type Employee, type Pending } from '../../packages/employee-journeys/src/index.ts';
import { createPublisher, type Event } from '../../packages/events/src/index.ts';
import { buildGateway } from '../../services/api-edge-bff/src/index.ts';
import { createPostgresService as createBookings, type Allocation, type Grant } from '../../services/bookings/src/index.ts';
import {
  createAdminPasswordVerifier, createPostgresService as createIdentity,
  type EmployeeResourceEntitlement, type EmployeeResourceGrant, type Options,
} from '../../services/identity-and-tenancy/src/index.ts';
import { localClient } from '../journeys/local-sdk.ts';
import type { withDatabases } from '../postgres/harness.ts';

type Databases = Parameters<Parameters<typeof withDatabases>[1]>[0];
type Trace = NonNullable<Parameters<typeof localClient>[4]>;
const site = { tenant: 'booking-tenant', campus: 'booking-campus' };
const tower = { ...site, resource: 'east-tower' };
const command = () => ({ idempotencyKey: randomUUID() });
const signal = new AbortController().signal;
const now = () => 59_000; // Public RFC 6238 vector for the Identity and client clocks. Slot deadlines use PostgreSQL.
const rights = [
  operations.listBookingSlots.permission, operations.getBookingSlot.permission,
  operations.getBooking.permission, operations.listMyBookings.permission, operations.createBookingHold.permission,
] as const;
const worker = (role: string, resource: string, permission: string): Authority => ({
  ...site, resource, role, principal: role, sessionId: randomUUID(), grantId: randomUUID(),
  grantVersion: 1, permissions: [permission],
});

export async function employeeBookingFixture(db: Databases) {
  const identityKey = randomBytes(32);
  const bookingKey = randomBytes(32);
  const password = randomBytes(32).toString('base64url');
  // These machine identities cannot enter the employee SDK or the gateway.
  const queue = worker('identity-reconciler', site.tenant, 'identity-and-tenancy.invitations');
  const inventory = worker('booking-inventory', tower.resource, 'bookings.inventory');
  const recovery = worker('booking-recovery', tower.resource, 'bookings.recovery');
  const publisher = worker('outbox-publisher', site.tenant, 'events.publish');
  const delivery = new Map<string, { uid: string; otp: string }>();
  const completions = new Map<string, GrantRecord[]>();
  const primary = new Map<string, Authority>();
  const issued = new Map<string, EmployeeResourceGrant>();
  const assignments = new Map<string, EmployeeResourceEntitlement>();
  const options: Options = {
    clock: now,
    accounts: [{
      uid: 'admin', grants: [{ tenantId: site.tenant, campusId: site.campus, resourceId: site.tenant, role: 'site-admin', level: 3 }],
      totpSecret: Buffer.from('12345678901234567890123456789012'), passwordVerifier: await createAdminPasswordVerifier(password),
    }],
    sendOtp: ({ challengeId, uid, otp }) => { delivery.set(challengeId, { uid, otp }); },
    onSession: (records, completion) => { completions.set(completion.result.sessionId, records); },
    employeeResources: scope => {
      const row = assignments.get(scope.employmentId);
      return row && row.principal === scope.principal && row.tenant === scope.tenant && row.campus === scope.campus ? [row] : [];
    },
  };
  function connect() {
    return createIdentity(options, {
      pool: db[identity.name].pool, key: identityKey,
      // S01 resolves live session state inside its own transaction.
      verify: (actor, permission) => actor.tenant === site.tenant && actor.campus === site.campus &&
        actor.permissions.includes(permission) && (
          (actor.role === 'bootstrap' && permission === operations.requestOtp.permission) ||
          isDeepStrictEqual(actor, queue) || isDeepStrictEqual(primary.get(actor.sessionId), actor)),
    });
  }
  let directory = connect();
  async function restart() {
    for (const name of [identity.name, bookings.name]) {
      const previous = db[name].pool;
      assert.notEqual(await db[name].restart(), previous);
      assert(previous.ended);
    }
    directory = connect();
  }
  async function live(actor: Authority) {
    const child = issued.get(actor.grantId);
    const parent = primary.get(actor.sessionId);
    if (!child || !isDeepStrictEqual(child.authority, actor) || child.parentGrantId !== parent?.grantId ||
      child.employmentId !== parent.resource || parent.principal !== actor.principal) return;
    const current = await directory.writer(actor, signal);
    if (isDeepStrictEqual(current?.authority, actor)) return child;
  }
  function matches(grant: Grant, actor: Authority) {
    return grant.principal === actor.principal && grant.tenant === actor.tenant && grant.campus === actor.campus &&
      grant.resource === actor.resource && grant.grantId === actor.grantId && grant.grantVersion === actor.grantVersion &&
      grant.role === actor.role && grant.shiftId === actor.shiftId;
  }
  function bookingService(snapshot?: EmployeeResourceGrant) {
    return createBookings({
      checkGrant: grant => snapshot && matches(grant, snapshot.authority)
        ? { active: true, employmentId: snapshot.employmentId } : { active: false },
    }, {
      pool: db[bookings.name].pool, key: bookingKey,
      verify: async (actor, permission) => actor.permissions.includes(permission) &&
        (isDeepStrictEqual(actor, inventory) || isDeepStrictEqual(actor, recovery) || !!await live(actor)),
    });
  }
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const window = { kid: 'w05', notBeforeMs: 0, signUntilMs: 600_000, verifyUntilMs: 900_000 };
  const realm = { issuer: 'test-identity', audience: 'test-gateway', now };
  const sign = createTokenIssuer({ ...realm, key: { ...window, privateKey } });
  const counts = { cache: 0, writer: 0, dispatch: 0 };
  const verify = createAuthorizer({
    ...realm, keys: [{ ...window, publicKey }],
    cache: async () => { counts.cache++; return 1; }, // Deliberately stale after the administrator revokes the tower grant.
    writer: (binding, abort) => { counts.writer++; return directory.writer(binding, abort); },
  });
  const app = buildGateway({
    domains: [identity, bookings], verify,
    authorizeResource: async ({ authority: actor, domain, operation }) => {
      if (domain === bookings.name) return actor.role === 'employee' && actor.resource === tower.resource &&
        issued.get(actor.grantId)?.kind === 'TOWER' && !!await live(actor);
      if (domain !== identity.name || !isDeepStrictEqual(primary.get(actor.sessionId), actor)) return false;
      if (actor.role === 'employee') return operation === 'getIdentitySession';
      return actor.role === 'site-admin' && actor.resource === site.tenant &&
        ['importEmployees', 'getEmployeeImport', 'confirmEmployeeImport', 'revokeGrant'].includes(operation);
    },
    dispatch: {
      [identity.name]: call => directory.dispatch(call),
      [bookings.name]: async call => {
        counts.dispatch++;
        assert(call.authority);
        return bookingService(await live(call.authority)).dispatch(call);
      },
    },
  });
  const clients: ApiClient[] = [];
  const controllers: Employee[] = [];
  function bind(record: GrantRecord, trace?: Trace) {
    const api = localClient(app, record.authority, sign(record), undefined, trace);
    clients.push(api);
    return { authority: record.authority, api };
  }
  async function signIn(uid: string, target: Input<'requestOtp'>['target']) {
    const api = createApiClient({
      bootstrap: site, transport: async ({ method, path, headers, body, bootstrap }) => {
        assert(bootstrap && !headers.authorization);
        const reply = await app.inject({ method, url: path, headers, payload: body });
        return { status: reply.statusCode, headers: { 'x-correlation-id': String(reply.headers['x-correlation-id']) },
          body: reply.json() };
      },
    });
    const login = employeeSignIn(api, site.tenant, site.campus);
    try {
      const { challengeId } = await login.requestOtp(target);
      const message = delivery.get(challengeId);
      delivery.delete(challengeId);
      assert(message && message.uid === uid);
      const factor = { challengeId, otp: message.otp };
      const result = await login.verify(uid === 'admin'
        ? { ...factor, kind: 'ADMIN', password, totp: '46119246' } : { ...factor, kind: 'OTP' });
      assert(result.state === 'SIGNED_IN' && result.uid === uid);
      const records = completions.get(result.sessionId);
      completions.delete(result.sessionId);
      assert(records && records.length === 1);
      const [record] = records;
      assert.equal(record.authority.sessionId, result.sessionId);
      assert.equal(record.authority.principal, uid);
      assert.equal(record.mfaVerified, uid === 'admin');
      primary.set(result.sessionId, record.authority);
      return { receipt: result, binding: bind(record) };
    } finally { login.close(); }
  }
  async function prepare() {
    const clock = Date.now();
    const at = (ms: number) => new Date(clock + ms).toISOString();
    const stock: Allocation = {
      ...tower, quota: 1, capacity: 1, firstUnit: 1, evidenceId: 'pilot-block', verifiedUntil: at(9_000_000),
      allocation: 'DEDICATED', blockedInLegacy: true, slot: {
        slotId: 'east-slot', resourceId: 'east-court', kind: 'COURT', label: 'Synthetic badminton court',
        startsAt: at(3_600_000), endsAt: at(7_200_000), availability: 'PUBLISHED', pricePaise: 20_000, version: 1,
      },
    };
    await bookingService().run(inventory, 'bookings.inventory', s => s.installInventory([stock]));
    const { binding: admin } = await signIn('admin', { kind: 'ACCOUNT', uid: 'admin' });
    const rows = ['one', 'two'].map(id => ({ name: 'Synthetic ' + id, employeeNumber: id, workEmail: id + '@example.invalid' }));
    const batch = await admin.api.call('importEmployees', { batchRef: randomUUID(), source: { kind: 'BULK', rows } }, command());
    const confirmed = await admin.api.call('confirmEmployeeImport', { id: batch.importId, expectedVersion: batch.version }, command());
    assert.equal(confirmed.invitationsQueued, 2);
    await restart();
    const imported = await admin.api.call('getEmployeeImport', { id: batch.importId });
    const invites = await directory.run(queue, queue.permissions[0], s => s.invitations());
    assert.equal(invites.length, 2);
    async function onboard(invite: typeof invites[number]) {
      const { receipt, binding } = await signIn(invite.uid, { kind: 'INVITATION', invitationId: invite.invitationId });
      const root = binding.authority;
      assert.equal(root.role, 'employee');
      assert(!root.permissions.includes(operations.createBookingHold.permission));
      assert(imported.rows.some(row => row.employmentId === root.resource));
      assert.deepEqual(await directory.resourceGrants(root, signal), []);
      // A trusted assignment references the imported employment. Only S01 can issue its grant and permissions.
      assignments.set(root.resource, {
        ...site, principal: root.principal, employmentId: root.resource, kind: 'TOWER', resourceId: tower.resource,
        entitlementId: randomUUID(), minimumLevel: 1, version: 1, active: true, startsAt: 0, endsAt: 900_000,
        permissions: rights,
      });
      const grants = await directory.resourceGrants(root, signal);
      assert.equal(grants.length, 1);
      const [child] = grants;
      assert.equal(child.parentGrantId, root.grantId);
      assert.equal(child.employmentId, root.resource);
      assert.equal(child.authority.resource, tower.resource);
      assert.equal(child.authority.sessionId, root.sessionId);
      assert.equal(child.kind, 'TOWER');
      issued.set(child.authority.grantId, child);
      const trace: Trace = { responses: [], disconnected: new Map(), notReceived: new Map() };
      const pending = new Map<string, Pending>();
      let interrupt = false;
      const secondary = { ...bind(child, trace), employmentId: child.employmentId, parentGrantId: child.parentGrantId };
      const employee = await openEmployee({
        identity: binding, signIn: receipt, domains: { bookings: secondary }, now,
        staffedHelp: 'Synthetic staffed desk', onLock: async () => {},
        journal: {
          ttlMs: 60_000,
          async reserve(ref) {
            assert.equal(ref.grantId, child.authority.grantId);
            assert.equal(ref.operation, 'createBookingHold');
            if (pending.size) return false;
            pending.set(ref.operationId, ref);
            if (interrupt) { trace.disconnected.set(ref.operationId, 'after'); interrupt = false; }
            return true;
          },
          async settle(ref) {
            assert.deepEqual(pending.get(ref.operationId), ref);
            pending.delete(ref.operationId);
          },
        },
      });
      controllers.push(employee);
      return { employee, binding, child, trace, pending, disconnect: () => { interrupt = true; } };
    }
    return { admin, first: await onboard(invites[0]), other: await onboard(invites[1]), from: at(0) };
  }

  function consume(event: Event) {
    assert.equal(event.type, 'identity.grant.revoked');
    assert.equal(event.tenantid, site.tenant);
    assert.equal(event.campusid, site.campus);
    return bookingService().run(recovery, 'bookings.recovery',
      s => s.onDeparture(tower, { type: event.type, data: event.data, eventId: event.id }));
  }
  async function publish() {
    const sender = createPublisher({
      pool: db[identity.name].pool, service: identity.name,
      verify: async (actor, permission) => permission === 'events.publish' && isDeepStrictEqual(actor, publisher),
    });
    const deliveries: Event[] = [];
    let failed: unknown;
    const publication = await sender.publishNext(publisher, async event => {
      try {
        await consume(event);
        deliveries.push(event);
        return 'ACK';
      } catch (cause) { failed = cause; throw cause; }
    });
    if (failed) throw failed;
    assert.equal(publication, 'PUBLISHED');
    assert.equal(deliveries.length, 1);
    return deliveries[0];
  }
  async function close() {
    try { await Promise.all(controllers.map(employee => employee.close())); }
    finally {
      clients.forEach(client => client.close());
      await app.close();
    }
  }
  return { prepare, counts, restart, publish, consume, close,
    writer: (actor: Authority) => directory.writer(actor, signal),
    resources: (parent: Authority) => directory.resourceGrants(parent, signal) };
}
