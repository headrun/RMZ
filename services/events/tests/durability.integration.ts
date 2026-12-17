import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Authority, Input, Output } from '@rmz/contracts';
import type { domain } from '@rmz/contracts/events';
import { withScope, type Pool } from '@rmz/db-core';
import { createPostgresService, workerPermission } from '../src/index.ts';
import { employee, fixtures, foreign, other, owner, request, site, worker } from './durable-fixture.ts';

export async function exercise(pool: Pool, restart: () => Promise<Pool>) {
  const fixture = fixtures();
  const key = randomBytes(32);
  const verify = (actor: Authority, permission: string) =>
    actor.grantVersion === 2 && actor.permissions.includes(permission);
  const service = () => createPostgresService(fixture.options, { key, pool, verify });
  async function call<K extends keyof typeof domain.operations>(
    actor: Authority, operation: K, input: Input<K>, id?: string,
  ): Promise<Output<K>> {
    return await service().dispatch(request(actor, operation, input, id)) as Output<K>;
  }
  const receive = (body: unknown, actor = worker) =>
    service().run(actor, workerPermission, s => s.receive(body));
  const decisions = (id: string) => service().run(worker, workerPermission, s => s.fundingDecisions(site, id));
  const publishKey = randomUUID();
  const listing = await call(owner, 'createCampusEvent', fixture.proposal, publishKey);
  pool = await restart();
  assert.deepEqual(await call(owner, 'createCampusEvent', fixture.proposal, publishKey), listing);
  await assert.rejects(call(owner, 'createCampusEvent', { ...fixture.proposal, capacity: 5 }, publishKey),
    { code: 'IDEMPOTENCY_CONFLICT' });
  await assert.rejects(call({ ...owner, grantVersion: 3 }, 'createCampusEvent', fixture.proposal, publishKey),
    { code: 'FORBIDDEN' });
  await assert.rejects(call({ ...owner, sessionId: 'fresh' }, 'createCampusEvent', fixture.proposal, publishKey),
    { code: 'FORBIDDEN' });
  assert.deepEqual((await call(employee, 'listCampusEvents', {})).items, [listing]);
  for (const actor of [foreign, { ...owner, tenant: 'tenant-b' }, { ...owner, campus: 'campus-south' }]) {
    assert.deepEqual((await call(actor, 'listCampusEvents', {})).items, []);
    await assert.rejects(call(actor, 'getOrganiserEventSales', { id: listing.id }),
      { code: actor === foreign ? 'FORBIDDEN' : 'NOT_FOUND' });
    assert.equal((await call(actor, 'getEventOperation', { id: publishKey, operation: 'createCampusEvent' }))
      .outcome.status, 'MISSING');
    await withScope(pool, actor, async client => {
      assert.equal((await client.query('SELECT event_id FROM campus_events')).rowCount, 0);
      assert.equal((await client.query('SELECT terms_id FROM event_terms')).rowCount, 0);
    });
  }
  const book = { eventId: listing.id, expectedVersion: 1 };
  const users = [employee, other];
  const keys = users.map(() => randomUUID());
  const bookings = await Promise.allSettled(users.map((a, i) => call(a, 'registerForEvent', book, keys[i])));
  const won = bookings.findIndex(result => result.status === 'fulfilled');
  assert.notEqual(won, -1);
  const winner = bookings[won];
  const loser = bookings[1 - won];
  assert(winner.status === 'fulfilled' && loser.status === 'rejected' && loser.reason.code === 'CONFLICT');
  const held = winner.value;
  const buyer = users[won];
  // Force an independent SQL contender through exactly the domain grants.
  // The losing employee has no live seat, so this tests the seat index itself.
  const rival = users[1 - won];
  await assert.rejects(withScope(pool, worker, client => client.query(`INSERT INTO event_registrations
    (tenant_id,campus_id,organiser_id,event_id,registration_id,person_id,employment_id,grant_id,
     grant_version,seat,price_paise,hold_until,state,funding)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,1,$10,$11,'HELD','PENDING')`,
  [site.tenant, site.campus, worker.resource, listing.id, randomUUID(), rival.principal, rival.resource,
    rival.grantId, rival.grantVersion, held.pricePaise, held.holdUntil])),
  { code: '23505', constraint: 'event_one_seat' });
  fixture.settings.personId = buyer.principal;
  pool = await restart();
  assert.deepEqual(await call(buyer, 'registerForEvent', book, keys[won]), held);
  await assert.rejects(call(users[1 - won], 'getEventRegistration', { id: held.id }), { code: 'NOT_FOUND' });
  await assert.rejects(call({ ...buyer, resource: 'new-employment' }, 'getEventRegistration', { id: held.id }),
    { code: 'NOT_FOUND' });
  const source = await service().run(worker, workerPermission, s => s.paymentSource(site, held.id));
  assert.equal(source.outstandingOnly, false);
  assert.equal(source.payerId, buyer.principal);
  assert.equal(source.grossPaise, 20000);

  const { message } = fixture.funded(held);
  await assert.rejects(receive(message, owner), { code: 'FORBIDDEN' });
  await assert.rejects(receive(message, { ...worker, resource: 'festival' }), { code: 'NOT_FOUND' });
  await assert.rejects(receive({ ...message, campusid: 'another' }), { code: 'FORBIDDEN' });
  await assert.rejects(service().run(worker, workerPermission, s => {
    s.receive(message);
    throw new Error('simulated failure before commit');
  }), { code: 'UNAVAILABLE' });
  assert.deepEqual(await decisions(held.id), []);
  assert.deepEqual(await call(buyer, 'getEventRegistration', { id: held.id }), held);
  await receive(message);
  const first = await decisions(held.id);
  assert.deepEqual(first.map(item => item.decision), ['COMMITTED']);
  pool = await restart();
  await receive(message);
  assert.deepEqual(await decisions(held.id), first);
  await assert.rejects(receive({ ...message, entityversion: 5 }), { code: 'CONFLICT' });
  assert.equal((await call(buyer, 'listMyEventRegistrations', {})).items[0].state, 'CONFIRMED');
  assert.deepEqual(await call(owner, 'getOrganiserTerms', {}), fixture.terms);
  const sales = await call(owner, 'getOrganiserEventSales', { id: listing.id });
  assert.equal(sales.bookedCount, 1);
  assert.equal(sales.grossPaise, 20000);
  assert.equal(sales.items[0].receipt?.partnerPayablePaise, 16000);
  assert.deepEqual(sales.items[0].receipt?.terms, fixture.terms);
  assert(!JSON.stringify(sales).includes(buyer.principal));

  const scans = listing.doorIds.map(doorId => ({
    id: randomUUID(), input: { ...book, doorId, presentationRef: 'synthetic-pass-cannot-open-gates' },
  }));
  // Lose the scanner grant after the reader returns. The final writer check
  // must roll back the ticket, receipt, audit of success and admission outbox.
  let active = true;
  const interrupted = createPostgresService({
    ...fixture.options,
    async verifyPass(...args) {
      const evidence = await fixture.options.verifyPass!(...args);
      active = false;
      return evidence;
    },
  }, { pool, key, verify: (actor, permission) => active && verify(actor, permission) });
  const failedScan = request(owner, 'validateEventTicket', scans[0].input);
  await assert.rejects(interrupted.dispatch(failedScan), { code: 'FORBIDDEN' });
  await withScope(pool, owner, async client => {
    assert.equal((await client.query('SELECT event_id FROM outbox_events')).rowCount, 0);
    assert.equal((await client.query('SELECT state FROM event_registrations')).rows[0].state, 'CONFIRMED');
    assert.equal((await client.query('SELECT operation_id FROM idempotency WHERE operation_id=$1',
      [failedScan.operationId])).rowCount, 0);
  });
  assert.equal((await call(owner, 'getEventOperation', {
    id: failedScan.operationId!, operation: 'validateEventTicket',
  })).outcome.status, 'MISSING');
  const replies = await Promise.all(scans.map(scan => call(owner, 'validateEventTicket', scan.input, scan.id)));
  assert.deepEqual(replies.map(reply => reply.decision).sort(), ['ADMITTED', 'DUPLICATE']);
  const admitted = replies.findIndex(reply => reply.decision === 'ADMITTED');
  const scan = scans[admitted];
  pool = await restart();
  assert.deepEqual(await call(owner, 'validateEventTicket', scan.input, scan.id), replies[admitted]);
  assert.equal(fixture.scans.length, 3);
  assert.deepEqual((await call(owner, 'getEventOperation', { id: scan.id, operation: 'validateEventTicket' })).outcome,
    { status: 'SCANNED', ...replies[admitted] });
  assert.equal((await service().run(worker, workerPermission, s => s.admissionEvents(site))).length, 1);
  await withScope(pool, owner, async client => {
    const rows = await client.query('SELECT registration_id,seat,state,operator_id,shift_id,door_id,scan_id FROM event_registrations');
    assert.deepEqual(rows.rows, [{ registration_id: held.id, seat: 1, state: 'ADMITTED', operator_id: owner.principal,
      shift_id: owner.shiftId, door_id: scan.input.doorId, scan_id: scan.id }]);
    const outbox = await client.query('SELECT business_key,envelope FROM outbox_events');
    assert.equal(outbox.rowCount, 1);
    assert.equal(outbox.rows[0].business_key, held.id);
    assert.equal(outbox.rows[0].envelope.type, 'ticket.admitted');
    assert(!JSON.stringify(outbox.rows).includes(scan.input.presentationRef));
    const permissions = await client.query(`SELECT
      has_column_privilege('campus_events','price_paise','UPDATE') AS alter_price,
      has_column_privilege('event_registrations','seat','UPDATE') AS move_seat,
      has_table_privilege('event_registrations','DELETE') AS remove,
      has_table_privilege('event_terms','UPDATE') AS rewrite`);
    assert.deepEqual(permissions.rows[0], { alter_price: false, move_seat: false, remove: false, rewrite: false });
  });

  const second = await call(owner, 'createCampusEvent', { ...fixture.proposal, eventRef: 'return' });
  const reserve = { ...book, eventId: second.id };
  const paid = await call(buyer, 'registerForEvent', reserve);
  const refund = fixture.funded(paid);
  await receive(refund.message);
  const cancelled = await call(buyer, 'cancelEventRegistration', { id: paid.id, expectedVersion: 2 });
  assert.equal(cancelled.funding, 'REVERSAL_PENDING');
  const intent = await decisions(paid.id);
  assert.deepEqual(intent.map(item => item.decision), ['COMMITTED', 'CANCELLED']);
  pool = await restart();
  assert.deepEqual(await decisions(paid.id), intent);
  refund.payment.intent.status = 'REVERSED';
  refund.payment.intent.version = 3;
  refund.payment.receipt.refundedCashPaise = 20000;
  const reversal = { ...refund.message, id: randomUUID(), type: 'funding.reversed', entityversion: 3,
    data: { ...refund.message.data, reversalId: 'reversal', extent: 'FULL' } };
  await receive(reversal);
  assert.equal((await call(buyer, 'getEventRegistration', { id: paid.id })).funding, 'REVERSED');
  fixture.settings.holdMs = 500;
  const delayed = await call(buyer, 'registerForEvent', reserve);
  const late = fixture.funded(delayed);
  await delay(Math.max(0, Date.parse(delayed.holdUntil) - Date.now() + 10));
  // One delivery can expire and reject a payment. Both versions must be projected.
  await receive(late.message);
  assert.equal((await call(buyer, 'getEventRegistration', { id: delayed.id })).state, 'EXPIRED');
  assert.deepEqual((await decisions(delayed.id)).map(item => item.decision), ['EXPIRED']);
  fixture.settings.holdMs = 60000;
  const replacement = await call(buyer, 'registerForEvent', reserve);
  await call(owner, 'cancelCampusEvent', { id: second.id, expectedVersion: 1 });
  pool = await restart();
  assert.equal((await call(buyer, 'getEventRegistration', { id: replacement.id })).state, 'CANCELLED');
  assert.deepEqual((await call(buyer, 'listCampusEvents', {})).items, [listing]);
  await assert.rejects(call(buyer, 'registerForEvent', reserve), { code: 'VERSION_CONFLICT' });
  await withScope(pool, buyer, async client => {
    const result = await client.query(`SELECT state,funding FROM event_registrations WHERE event_id=$1 ORDER BY booked_at`, [second.id]);
    assert.deepEqual(result.rows, [
      { state: 'CANCELLED', funding: 'REVERSED' },
      { state: 'EXPIRED', funding: 'REVERSAL_PENDING' },
      { state: 'CANCELLED', funding: 'RELEASED' },
    ]);
  });

  const third = await call(owner, 'createCampusEvent', { ...fixture.proposal, eventRef: 'departure' });
  const finalKey = randomUUID();
  const last = await call(rival, 'registerForEvent', { ...book, eventId: third.id }, finalKey);
  const grant = { ...message, id: randomUUID(), source: '/services/identity-and-tenancy',
    type: 'identity.grant.revoked', subject: rival.grantId,
    data: { principalId: rival.principal, grantId: rival.grantId } };
  await receive(grant, { ...worker, resource: foreign.resource });
  assert.equal((await call(rival, 'getEventRegistration', { id: last.id })).state, 'HELD');
  await receive(grant);
  pool = await restart();
  await assert.rejects(call(rival, 'registerForEvent', { ...book, eventId: third.id }, finalKey),
    { code: 'FORBIDDEN' });
  assert.equal((await call(owner, 'getOrganiserEventSales', { id: third.id })).items[0].state, 'CANCELLED');
  assert.equal((await call(buyer, 'getEventRegistration', { id: held.id })).state, 'ADMITTED');
}
