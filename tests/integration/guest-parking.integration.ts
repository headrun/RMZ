import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { operations as op } from '@rmz/contracts';
import { withDatabases } from '../postgres/harness.ts';
import { command } from './guest-claim-fixtures.ts';
import { site } from './guest-claim-owners.ts';
import { guestParkingFixture } from './guest-parking-fixtures.ts';
import { checkout } from './guest-parking-provider.ts';
import { fee } from './parking-fixtures.ts';

const denied = { code: 'FORBIDDEN', status: 403 };
const forbidden = { code: 'FORBIDDEN' };
const invalidLink = { code: 'UNAUTHENTICATED', status: 401 };
const domains = ['identity-and-tenancy', 'visitors-and-parcels', 'access-and-safety', 'mobility', 'payments-and-finance'];

void withDatabases(domains, async db => {
  const h = await guestParkingFixture(db);
  type Session = Awaited<ReturnType<typeof h.exchange>>;
  const issue = (session: Session) => session.api.call('issueCampusCredential',
    { issuanceId: randomUUID(), medium: 'ROTATING_QR' }, command());
  const read = (session: Session, id: string, previous?: unknown) =>
    session.api.call('getParkingSession', { id }, { previous });

  async function arrive(index: number, mode: 'SELF' | 'VALET') {
    const member = h.members[index];
    const session = await h.exchange(h.link(member));
    const visit = { id: member.visitId, memberId: member.memberId };
    assert.equal((await session.api.call('getVisitorItinerary', visit)).entitlementId, member.entitlementId);
    await h.arrive(member.memberId, (await issue(session)).presentationRef);
    const unused = await issue(session);
    const vehicle = await h.park(member, mode);
    assert.equal(vehicle.payer, 'VISITOR');
    assert.equal(vehicle.state, 'PARKED');
    const ticket = await read(session, vehicle.id);
    assert.equal(ticket.id, vehicle.id);
    const kind = mode === 'SELF' ? 'PARKING_PAYMENT' as const : 'RETURN' as const;
    const status = { ...visit, kind, resourceId: ticket.id };
    const lookup = { ...site, ...status, guestId: member.holder };
    return { member, visit, session, ticket, status, lookup, unused, link: () => h.link(member, kind, ticket.id) };
  }

  try {
    const valet = await arrive(0, 'VALET');
    const self = await arrive(1, 'SELF');
    assert.equal(valet.visit.id, self.visit.id);
    assert.notEqual(valet.member.holder, self.member.holder);
    await assert.rejects(read(valet.session, self.ticket.id), denied);
    await assert.rejects(read(self.session, valet.ticket.id), denied);
    const pin = await h.pin(valet.ticket.id);
    assert.equal(pin.owner, valet.member.holder);
    const retrieval = { id: valet.ticket.id, expectedVersion: valet.ticket.version };
    await assert.rejects(self.session.api.call('requestValetReturn', retrieval, command()), denied);
    const requestKey = command();
    const requested = await valet.session.api.call('requestValetReturn', retrieval, requestKey);
    assert.deepEqual(requested.service, { mode: 'VALET', custody: { state: 'REQUESTED' } });
    assert.deepEqual(await valet.session.api.call('getMobilityOperation', { id: requestKey.idempotencyKey }),
      { id: requestKey.idempotencyKey, result: { state: 'COMMITTED', entityId: requested.id, version: requested.version } });
    const bill = await h.openBill(self.member, self.ticket);
    const { obligationId: id } = bill.intent;
    for (const change of [{ guestId: valet.member.holder }, { memberId: valet.member.memberId },
      { entitlementId: valet.member.entitlementId }, { resourceId: valet.ticket.id }, { obligationId: randomUUID() },
      { resource: 'wrong' }, { tenant: 'wrong' }, { campus: 'wrong' }]) {
      await assert.rejects(h.readPayer({ ...bill.binding, ...change }), forbidden);
    }
    await assert.rejects(self.session.api.call('getPaymentIntent', { id }), denied);
    for (const row of [self, valet]) await assert.rejects(h.outstanding(row.lookup), forbidden);

    h.advance();
    await h.checkout(valet.member.memberId);
    await h.checkout(self.member.memberId);
    await h.restart();
    for (const row of [self, valet]) {
      await assert.rejects(h.active(row.member.memberId), forbidden);
      assert.equal(await h.writer(row.session.actor), null);
      await assert.rejects(read(row.session, row.ticket.id, row.ticket), denied);
      await assert.rejects(issue(row.session), denied);
      await assert.rejects(h.scan(row.member.memberId, row.unused.presentationRef), forbidden);
      await assert.rejects(h.exchange(h.link(row.member)), invalidLink);
    }
    // The guest and visit alone cannot substitute for S04's exact resource and obligation.
    const lookups = h.checks.outstanding;
    for (const [row, other] of [[self, valet], [valet, self]]) {
      await assert.rejects(h.outstanding({ ...row.lookup, resourceId: other.ticket.id, kind: other.status.kind }), forbidden);
      await assert.rejects(h.exchange(h.link(row.member, other.status.kind, other.ticket.id)), invalidLink);
    }
    assert(h.checks.outstanding > lookups);
    const returnLink = valet.link();
    const returning = await h.exchange(returnLink);
    const waiting = await h.exchange(self.link());
    assert.deepEqual(returning.actor.permissions, [op.getOutstandingVisitService.permission, op.getParkingSession.permission]);
    assert.equal(returning.actor.resource, valet.ticket.id);
    assert.equal(waiting.actor.resource, self.ticket.id);
    assert.deepEqual((await read(returning, requested.id)).service, requested.service);
    const before = await read(waiting, self.ticket.id);
    assert.equal(before.settlement.state, 'PENDING');
    const unavailable = await waiting.api.call('getPaymentMethods', { id });
    assert.deepEqual(unavailable.methods, []);
    await assert.rejects(waiting.api.call('startPaymentAttempt', {
      id, expectedVersion: unavailable.version, method: 'UPI',
    }, command()), denied);
    assert.equal((await h.pending()).attempts.length, 0);
    await assert.rejects(h.exchange(returnLink), invalidLink);
    await assert.rejects(returning.api.call('requestValetReturn', retrieval, command()), denied);
    await assert.rejects(returning.api.call('getPaymentIntent', { id }), denied);
    await assert.rejects(waiting.api.call('requestValetReturn', retrieval, command()), denied);
    for (const session of [returning, waiting]) {
      await assert.rejects(issue(session), denied);
      await assert.rejects(session.api.call('getIdentitySession', {}), denied);
      await assert.rejects(session.api.call('getVisitorItinerary', self.visit), denied);
      await assert.rejects(session.api.call('listParkingSessions', {}), denied);
    }
    await assert.rejects(read(waiting, valet.ticket.id), denied);
    await assert.rejects(read(returning, self.ticket.id), denied);
    await assert.rejects(waiting.api.call('getOutstandingVisitService', valet.status), denied);
    const returnProof = await h.outstanding(valet.lookup);
    assert.deepEqual(await returning.api.call('getOutstandingVisitService', valet.status), {
      kind: 'RETURN', resourceId: valet.ticket.id, version: requested.version, expiresAt: returnProof.expiresAt,
    });
    const returned = await h.returnCar(requested, pin.pin);
    assert.deepEqual(returned.service, { mode: 'VALET', custody: { state: 'RETURNED' } });
    const due = await h.release(bill);
    assert.equal(due.state, 'EXITED');
    assert.equal(due.settlement.state, 'REQUESTED');
    await h.restart();
    assert.equal(await h.writer(returning.actor), null);
    await assert.rejects(read(returning, requested.id, requested), denied);
    await assert.rejects(h.exchange(valet.link()), invalidLink);
    await assert.rejects(h.outstanding(valet.lookup), forbidden);
    // The debt changed version too. A status link for PENDING cannot spend against the replacement.
    assert.equal(await h.writer(waiting.actor), null);
    await assert.rejects(read(waiting, self.ticket.id, before), denied);
    await assert.rejects(waiting.api.call('getPaymentMethods', { id }), denied);

    const payer = await h.exchange(self.link());
    assert.equal(payer.actor.resource, self.ticket.id);
    assert.deepEqual(new Set(payer.actor.permissions), new Set([
      op.getOutstandingVisitService.permission, op.getParkingSession.permission, op.getPaymentIntent.permission,
      op.getPaymentMethods.permission, op.startPaymentAttempt.permission, op.getFinanceOperation.permission,
    ]));
    await assert.rejects(issue(payer), denied);
    await assert.rejects(payer.api.call('createPaymentIntent', { sourceType: 'PARKING', sourceId: due.id }, command()), denied);
    const parking = await read(payer, self.ticket.id);
    assert.deepEqual(parking.settlement, due.settlement);
    const intent = await payer.api.call('getPaymentIntent', { id: parking.settlement.obligationId });
    assert.equal(intent.sourceType, 'PARKING');
    assert.equal(intent.sourceId, parking.id);
    assert.equal(intent.cashDuePaise, fee);
    assert.equal(intent.status, 'OPEN');
    const methods = await payer.api.call('getPaymentMethods', { id });
    assert.deepEqual(methods.methods, [{ method: 'UPI', flow: 'REDIRECT' }]);
    const proof = await payer.api.call('getOutstandingVisitService', self.status);
    assert.equal(proof.version, parking.version);
    assert.equal(proof.resourceId, parking.id);
    await assert.rejects(payer.api.call('startPaymentAttempt', {
      id, expectedVersion: methods.version, method: 'HOST_BILLING',
    }, command()), denied);
    assert.equal((await h.pending()).attempts.length, 0);
    const eligibilityReads = h.checks.payment;
    const attemptKey = command();
    const input = { id, method: 'UPI', expectedVersion: methods.version } as const;
    const started = await payer.api.call('startPaymentAttempt', input, attemptKey);
    assert.equal(started.obligationId, id);
    assert.equal(started.attempt.amountPaise, fee);
    assert.equal(started.attempt.status, 'PENDING');
    assert(h.checks.payment > eligibilityReads);
    const rail = await checkout(h.now, parking.id, started, async () => (await h.pending()).attempts);
    await h.restart();
    const ref = { id: attemptKey.idempotencyKey };
    await assert.rejects(payer.api.call('getFinanceOperation', { id: requestKey.idempotencyKey }), denied);
    assert.deepEqual(await payer.api.call('getFinanceOperation', ref), { status: 'COMMITTED', resultId: started.attempt.attemptId });
    assert.equal((await payer.api.call('getPaymentIntent', { id })).status, 'PENDING');
    await assert.rejects(payer.api.call('startPaymentAttempt', input, command()), { code: 'VERSION_CONFLICT' });
    assert.equal((await h.pending()).attempts.length, 1);
    const committed = await h.settle(bill, await rail.capture());
    await h.restart();
    const settled = await h.ticket(parking.id);
    assert.equal(settled.state, 'EXITED');
    assert.deepEqual(settled.settlement, { ...parking.settlement, state: 'SETTLED', receiptId: committed.receiptId });
    assert.equal(await h.writer(payer.actor), null);
    await assert.rejects(h.readPayer(bill.binding), forbidden);
    await assert.rejects(h.outstanding(self.lookup), forbidden);
    await assert.rejects(h.exchange(self.link()), invalidLink);
    await assert.rejects(read(payer, self.ticket.id, parking), denied);
    await assert.rejects(payer.api.call('getPaymentIntent', { id }, { previous: intent }), denied);
    await assert.rejects(payer.api.call('getFinanceOperation', ref), denied);
    await assert.rejects(payer.api.call('startPaymentAttempt', input, attemptKey), denied);
    await assert.rejects(issue(payer), denied);
    for (const row of [self, valet]) await assert.rejects(h.scan(row.member.memberId, row.unused.presentationRef), forbidden);
    assert.equal((await h.pending()).attempts.length, 0);
    console.log('PASS private PostgreSQL 16 · guest parking · limited return and payment after checkout, terminal closure, no re-entry');
  } finally {
    await h.close();
  }
});
