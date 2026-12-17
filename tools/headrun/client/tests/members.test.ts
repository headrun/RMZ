import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { operations } from '@rmz/contracts';
import { tenantContext } from '../../portals/tenant/assignment.ts';
import { grants } from '../../runtime/grants.ts';
import { parseContext, sameBinding } from '../context.ts';
import { openPilotSession } from '../index.ts';
import { activeVisit, checkedOut } from './visits.ts';

function login(portal: string) {
  const base = { portal, sessionId: randomUUID(), expiresAtMs: Date.now() + 3_600_000,
    mfaVerified: ['tenant', 'admin'].includes(portal) };
  return { ...base, expiresAt: new Date(base.expiresAtMs).toISOString(),
    authorities: grants(base).map(row => row.authority) };
}

test('an employee profile is pseudonymous and bound to the current verified employment', () => {
  const base = login('customer');
  const principal = randomUUID();
  const employment = randomUUID();
  const authorities = base.authorities.map((actor, index) => ({ ...actor, principal,
    resource: index === 0 ? employment : actor.resource, grantId: randomUUID() }));
  const member = { displayName: 'Employee ' + employment.slice(0, 8).toUpperCase() };
  const named = { ...base, authorities, member };
  const parsed = parseContext('customer', named);
  assert.deepEqual(parsed.member, member);
  assert.ok(Object.isFrozen(parsed.member));
  assert.equal(parseContext('customer', base).member, undefined);
  for (const invalid of [
    { authorities: base.authorities }, { member: { displayName: 'private@example.invalid' } },
    { member: { ...member, email: 'private@example.invalid' } },
    { authorities: authorities.map((actor, index) => index === 1 ? { ...actor, principal: randomUUID() } : actor) },
    { authorities: authorities.map((actor, index) => index === 0 ? { ...actor, resource: 'wrong-employment' } : actor) },
  ]) assert.throws(() => parseContext('customer', { ...named, ...invalid }), { code: 'FORBIDDEN' });
  assert.throws(() => parseContext('admin', { ...login('admin'), member }), { code: 'FORBIDDEN' });
});

test('tenant roster and voucher recipients refresh without altering authority, then revocation retires the session', async t => {
  const base = login('tenant');
  const [admin] = grants(base);
  const tenant = tenantContext(admin.authority, admin, [], base.authorities, 'headrun.com');
  assert.ok(tenant);
  const original = { ...base, tenant };
  const label = 'Employee AAAAAAAA';
  const person = { id: 'aaaaaaaa-1111-4111-8111-111111111111', label, expectedVersion: 1,
    principal: randomUUID(), codeEligible: true, vehicleId: 'vehicle-alias' };
  const initial = parseContext('tenant', original);
  const changed = { ...original, tenant: { ...tenant, assignment: { ...tenant.assignment,
    people: [person], vouchers: [{ ...operations.issueVoucher.example.input, label: 'Offer', recurrence: 'Once' }],
  } } };
  const refreshed = parseContext('tenant', changed);
  assert.deepEqual(refreshed.tenantAssignment?.assignment.people, [person]);
  assert.ok(sameBinding(initial, refreshed));
  for (const assignment of [
    { approvedDomain: undefined }, { company: 'Other' }, { importRef: 'new-batch' }, { asOfDay: '2050-01-01' },
  ]) {
    const other = parseContext('tenant', { ...changed, tenant: {
      ...tenant, assignment: { ...changed.tenant.assignment, ...assignment },
    } });
    assert.equal(sameBinding(initial, other), false);
  }
  const alternate = randomUUID();
  const seeded = { ...changed, authorities: changed.authorities.map(row => ({
    ...row, principal: alternate, grantId: randomUUID(),
  })) };
  assert.equal(sameBinding(initial, parseContext('tenant', seeded)), false);
  assert.throws(() => parseContext('tenant', { ...seeded,
    authorities: [base.authorities[0], ...seeded.authorities.slice(1)] }), { code: 'FORBIDDEN' });
  let body: unknown = original;
  t.mock.method(globalThis, 'fetch', async () => Response.json(body, { headers: { 'x-csrf-token': 'synthetic-token' } }));
  const session = await openPilotSession('tenant');
  t.after(session.close);
  const client = session.createClient(session.authorities[0]);
  body = changed;
  assert.deepEqual((await session.refreshTenantAssignment!(new AbortController().signal)).assignment.people, [person]);
  assert.equal(session.signal.aborted, false);
  body = { ...changed, authorities: changed.authorities.slice(0, -1) };
  assert.equal(await session.revalidate(), false);
  assert.ok(session.signal.aborted);
  assert.equal(client.matches(session.authorities[0]), false);
  await assert.rejects(session.refreshTenantAssignment!(new AbortController().signal));
});

test('only a named Front Office duty can see the correct relief or technician, with no grant implied', () => {
  const front = login('front-office');
  const shiftId = 'staff-shift-' + 'b'.repeat(64);
  for (const role of ['lobby-manager', 'reception']) {
    const source = front.authorities.find(row => row.role === role)!;
    const actor = { ...source, principal: randomUUID(), grantId: 'staff-' + 'a'.repeat(64),
      shiftId: 'staff-shift-' + 'a'.repeat(64) };
    const slotId = role === 'lobby-manager' ? 'pilot-facilities-tower-a' : 'pilot-reception-b-desk-a';
    const target = { slotId, principal: randomUUID(), shiftId };
    const current = { ...front, authorities: [actor], duties: [target] };
    const assignment = parseContext('front-office', current);
    assert.deepEqual(assignment.duties, [target]);
    assert.deepEqual(assignment.authorities, [actor]);
    assert.equal(sameBinding(assignment, parseContext('front-office', { ...current, duties: [] })), false);
    for (const invalid of [
      { duties: [target, target] }, { duties: [{ ...target, principal: actor.principal }] },
      { duties: [{ ...target, shiftId: actor.shiftId }] }, { duties: [{ ...target, shiftId: 'stale' }] },
      { duties: [{ ...target, slotId: 'pilot-runner-outlet-a' }] }, { authorities: [source] },
      { authorities: [{ ...actor, permissions: [] }] }, { authorities: [{ ...actor, shiftId }] },
    ]) assert.throws(() => parseContext('front-office', { ...current, ...invalid }), { code: 'FORBIDDEN' });
    assert.throws(() => parseContext('customer', { ...login('customer'), duties: [target] }), { code: 'FORBIDDEN' });
  }
});

test('only the MFA admin sees staff and registration options, with exercises independently disabled', () => {
  const base = login('admin');
  const admin = { staffEnabled: true, exercisesDisabled: true, registration: operations.registerTenant.example.input };
  const active = parseContext('admin', { ...base, admin });
  assert.equal(active.staffEnabled, true);
  assert.deepEqual(active.registration, admin.registration);
  assert.equal(active.exercisesDisabled, true);
  assert.equal(sameBinding(active, parseContext('admin', base)), false);
  assert.throws(() => parseContext('admin', { ...base, admin, mfaVerified: false }));
  assert.throws(() => parseContext('admin', { ...base, admin: { registration: {} } }));
  const denied = parseContext('customer', { ...login('customer'), admin });
  assert.equal(denied.staffEnabled, undefined);
  assert.equal(denied.registration, undefined);
  assert.equal(denied.exercisesDisabled, undefined);
});

test('active and outstanding visitor grants must name the same allowlisted guest on every service', () => {
  const live = activeVisit();
  const closed = checkedOut();
  for (const guestId of ['guest-b', 'guest-001', 'guest-250', 'guest-000', 'guest-251', 'unknown']) {
    const active = { ...live, visitor: { ...live.visitor, guestId },
      authorities: live.authorities.map(grant => ({ ...grant, principal: guestId })) };
    const ended = { ...closed, outstandingVisitor: closed.outstandingVisitor.map(row => ({ ...row, guestId })),
      authorities: closed.authorities.map(grant => ({ ...grant, principal: guestId })) };
    if (['guest-000', 'guest-251', 'unknown'].includes(guestId)) {
      assert.throws(() => parseContext('visitor', active));
      assert.throws(() => parseContext('visitor', ended));
      continue;
    }
    assert.equal(parseContext('visitor', active).visitor?.guestId, guestId);
    assert.equal(parseContext('visitor', ended).outstandingVisitor?.[0].guestId, guestId);
    assert.throws(() => parseContext('visitor', { ...active, visitor: live.visitor }));
    assert.throws(() => parseContext('visitor', { ...active,
      authorities: [live.authorities[0], ...active.authorities.slice(1)] }));
    assert.throws(() => parseContext('visitor', { ...ended,
      outstandingVisitor: [...ended.outstandingVisitor.slice(0, -1), closed.outstandingVisitor.at(-1)] }));
    assert.throws(() => parseContext('visitor', { ...ended,
      authorities: [closed.authorities[0], ...ended.authorities.slice(1)] }));
  }
});
