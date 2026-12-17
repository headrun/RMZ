import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PendingAction } from '../../packages/employee-journeys/src/index.ts';
import { withDatabases } from '../postgres/harness.ts';
import { employeeBookingFixture } from './employee-booking-fixtures.ts';

// W-05 / E21. S01 signs in two employees, then issues each a separate employment-bound tower grant.
// Keep the real A01 controllers, signed SDKs and their cached responses across fresh S01/S11 pools.
void withDatabases(['identity-and-tenancy', 'bookings'], async db => {
  const h = await employeeBookingFixture(db);
  try {
    const { first, other, admin, from } = await h.prepare();
    const original = first.employee.bookings;
    const control = other.employee.bookings;
    const query = { kind: 'COURT', from } as const;
    const available = await original.slots(query);
    assert.equal(available.items.length, 1);
    const [court] = available.items;
    assert.equal(court.availability, 'PUBLISHED');
    assert.equal(court.remaining, 1);
    assert.equal(court.pricePaise, 20_000);
    assert.notEqual(first.child.authority.grantId, other.child.authority.grantId);
    assert.notEqual(first.child.employmentId, other.child.employmentId);
    const held = await original.hold(court.slotId, court.version);
    assert.equal(held.state, 'HELD');
    assert.equal(held.resourceId, court.resourceId);
    assert(Date.parse(held.expiresAt) > Date.now());
    assert.equal(first.pending.size, 0);
    const previous = await original.booking(held.bookingId);
    assert.deepEqual(previous, held);
    await h.restart();
    assert.deepEqual(await original.booking(held.bookingId), held);
    assert.equal(first.trace.responses.at(-1)?.status, 304);
    await assert.rejects(control.booking(held.bookingId), { status: 404, code: 'NOT_FOUND' });
    assert.deepEqual((await control.history()).items, []);
    assert.equal((await control.slots(query)).items[0].remaining, 0);

    const grant = first.child.authority;
    const revoked = await admin.api.call('revokeGrant', { id: grant.grantId, expectedVersion: grant.grantVersion },
      { idempotencyKey: randomUUID() });
    assert.equal(revoked.localAccess, 'DENIED');
    await h.restart();
    assert.equal(await h.writer(grant), null);
    assert.deepEqual(await h.resources(first.binding.authority), []);
    assert.deepEqual((await h.writer(first.binding.authority))?.authority, first.binding.authority);
    assert.deepEqual((await h.writer(other.child.authority))?.authority, other.child.authority);
    const before = { ...h.counts };
    await assert.rejects(original.booking(held.bookingId), { status: 403, code: 'FORBIDDEN' });
    assert.equal(first.trace.responses.at(-1)?.conditional, true);
    assert.equal(first.trace.responses.at(-1)?.status, 403);
    assert.deepEqual(h.counts, { cache: before.cache + 1, writer: before.writer + 1, dispatch: before.dispatch });
    await assert.rejects(original.slots(query), { status: 403, code: 'FORBIDDEN' });
    const session = await first.binding.api.call('getIdentitySession', {});
    assert.deepEqual(session.grants.map(g => g.grantId), [first.binding.authority.grantId]);
    // Denial is synchronous. The unit stays occupied until the verified owner event releases the hold.
    assert.equal((await control.slots(query)).items[0].remaining, 0);
    const event = await h.publish();
    assert.equal(event.subject, grant.grantId);
    assert.deepEqual(event.data, { grantId: grant.grantId, principalId: grant.principal });
    await h.restart();
    const [released] = (await control.slots(query)).items;
    assert.equal(released.remaining, 1);

    // The second employee loses the reply after commit. Recover by status with the original opaque reference.
    other.disconnect();
    await assert.rejects(control.hold(released.slotId, released.version), PendingAction);
    assert.equal(other.pending.size, 1);
    const [ref] = [...other.pending.values()];
    assert.equal(ref.slotId, court.slotId);
    assert.equal(ref.principal, other.binding.authority.principal);
    await h.restart();
    await h.consume(event);
    const resolved = await other.employee.recover(ref);
    const replacement = await control.booking(ref.businessId);
    assert.deepEqual(resolved, replacement);
    assert.equal(replacement.state, 'HELD');
    assert.notEqual(replacement.bookingId, held.bookingId);
    assert.equal(other.pending.size, 0);
    assert.deepEqual((await control.history()).items, [replacement]);
    assert.equal((await control.slots(query)).items[0].remaining, 0);
    await assert.rejects(original.hold(court.slotId, court.version), { status: 403, code: 'FORBIDDEN' });
    console.log('PASS W-05 · S01 tower grant → A01 SDK → BFF → S11, revoked 304 became 403, replacement recovered once');
  } finally { await h.close(); }
});
