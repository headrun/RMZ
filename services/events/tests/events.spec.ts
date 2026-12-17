import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Authority, Input, Output } from '@rmz/contracts';
import { domain } from '@rmz/contracts/events';
import { ServiceError, type GatewayCall } from '@rmz/service-runtime';
import { createService, type FundingEvidence, type Options, type PassEvidence } from '../src/index.ts';

const start = Date.parse('2027-09-09T10:00:00Z');
const iso = (delta = 0) => new Date(start + delta).toISOString();
const site = { tenant: 'tenant-a', campus: 'campus-a' };
function actor(role: string, principal: string, resource = principal): Authority {
  return {
    ...site, principal, role, resource, grantId: 'grant-' + principal, grantVersion: 2,
    sessionId: 'session-' + principal, permissions: Object.values(domain.operations).map(o => o.permission),
    ...(role === 'organiser' || role === 'lobby-manager' ? { shiftId: 'shift-' + principal } : {}),
  };
}
const employee = actor('employee', 'employee-a', 'employment-employee-a');
const other = actor('employee', 'employee-b', 'employment-employee-b');
const owner = actor('organiser', 'staff-a', 'promoter');
const finance = actor('finance', 'finance-a', 'promoter');
const proposal = {
  eventRef: 'concert-reference', title: 'Jazz night', venueId: 'auditorium', doorIds: ['north', 'east'],
  capacity: 1, pricePaise: 20000, salesOpenAt: iso(-60000), salesCloseAt: iso(600000),
  admissionOpensAt: iso(-30000), admissionClosesAt: iso(900000), startsAt: iso(800000), endsAt: iso(1200000),
};
const terms = {
  termsId: 'terms-original', version: 3, effectiveAt: iso(-3600000),
  partnerShareBps: 8000, dueBasis: 'POST_EVENT' as const, delayDays: 2,
};
const updatedTerms = { ...terms, version: 4, partnerShareBps: 7500, effectiveAt: iso(30000) };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function message(type: string, subject: string, data: object, entityversion = 2) {
  return {
    specversion: '1.0', id: randomUUID(), type, subject, time: iso(), tenantid: site.tenant, campusid: site.campus,
    source: type.startsWith('identity.') ? '/services/identity-and-tenancy' : '/services/payments-and-finance',
    correlationid: 'trace-1', causationid: 'command-1', datacontenttype: 'application/json',
    entityversion, schemaversion: '1.0.0', data,
  };
}

function setup(overrides: Options = {}) {
  let at = start;
  const payments = new Map<string, FundingEvidence>();
  const revoked = new Set<string>();
  const check: NonNullable<Options['verifyPass']> = async (_operator, input, scanId) => ({
    ...site, eventId: input.eventId, doorId: input.doorId,
    personId: input.presentationRef === 'another-pass' ? other.principal : employee.principal,
    validation: { validationId: scanId, purpose: 'EVENT', kind: 'EMPLOYEE', expiresAt: iso(810000), version: 1 },
  });
  const service = createService({
    now: () => at,
    isCurrent: a => !revoked.has(a.grantId) &&
      (a.role !== 'employee' || a.resource === 'employment-' + a.principal),
    eligibility: a => ({ employmentId: 'employment-' + a.principal, holdMs: 60000 }),
    approveEvent: (_partner, input) => input.venueId === 'auditorium',
    termsAt: (s, time) => ({
      ...(time < start + 30000 ? terms : updatedTerms), rulesId: 'fee-rules',
      partnerId: s.organiserId, partnerKind: 'ORGANISER',
    }),
    funding: (_s, registration) => payments.get(registration),
    verifyPass: check,
    ...overrides,
  });
  async function call<K extends keyof typeof domain.operations>(
    authority: Authority, operation: K, input: Input<K>, operationId = randomUUID() as string,
  ): Promise<Output<K>> {
    const request: GatewayCall = {
      domain: 'events', operation, authority, tenant: authority.tenant, campus: authority.campus, input,
      correlationId: 'trace-test', operationId,
    };
    return await service.dispatch(request) as Output<K>;
  }
  function publish(input: Partial<typeof proposal> = {}) {
    return call(owner, 'createCampusEvent', { ...proposal, ...input });
  }
  function book(eventId: string, user = employee, key?: string) {
    return call(user, 'registerForEvent', { eventId, expectedVersion: 1 }, key);
  }
  function scan(eventId: string, doorId = 'north', user = owner, key?: string, presentationRef = 'campus-pass') {
    return call(user, 'validateEventTicket', { eventId, doorId, presentationRef, expectedVersion: 1 }, key);
  }
  function evidence(reg: Output<'registerForEvent'>, benefitPaise = 0, discountPaise = 0) {
    const obligationId = 'payment-' + reg.id;
    const cashPaise = reg.pricePaise - benefitPaise - discountPaise;
    const data = { obligationId, sourceId: reg.id, sourceType: 'EVENT' as const };
    const result: FundingEvidence = {
      intent: {
        ...data, version: 2, grossPaise: reg.pricePaise, discountPaise, benefitPaise,
        cashDuePaise: cashPaise, status: 'CONFIRMED', receiptId: 'receipt-' + reg.id,
      },
      saleAt: new Date(at).toISOString(),
      receipt: {
        obligationId, cashPaise, discountPaise, benefitPaise, terms: at >= start + 30000 ? updatedTerms : terms,
        partnerPayablePaise: (reg.pricePaise - discountPaise) * 0.8, refundedCashPaise: 0,
        dueAt: iso(1200000 + 2 * 86400000), payoutId: null, settledAt: null,
      },
    };
    payments.set(reg.id, result);
    return { ...result, message: message('funding.confirmed', obligationId, data) };
  }
  return {
    service, call, publish, book, scan, evidence, check, revoked,
    time: (delta: number) => { at = start + delta; },
  };
}

describe('PRD-26 · holds and single admission', () => {
  it('prices an event from its authoritative hold and fences history, quotes and outbox by scope', async () => {
    const f = setup({ isCurrent: () => true });
    const e = await f.publish();
    const t = await f.book(e.id);
    const anotherJob = { ...employee, resource: 'another-job', grantId: 'new-grant' };
    expect((await f.call(anotherJob, 'listMyEventRegistrations', {})).items).toEqual([]);
    await expect(f.call(anotherJob, 'getEventRegistration', { id: t.id })).rejects.toThrow('NOT_FOUND');
    const foreign = { ...site, campus: 'other-campus' };
    expect(() => f.service.paymentSource(foreign, t.id)).toThrow('NOT_FOUND');
    expect(f.service.paymentSource(site, t.id)).toMatchObject({
      payerId: employee.principal, resourceId: employee.resource, partnerId: owner.resource, grossPaise: 20000,
      sourceType: 'EVENT', sourceId: t.id, outstandingOnly: false,
    });
    const p = f.evidence(t);
    expect(() => f.service.receive({ ...p.message, subject: 'mismatch' })).toThrow('INVALID_INPUT');
    expect(() => f.service.receive({ ...p.message, type: 'payment.captured' })).toThrow('INVALID_INPUT');
    f.service.receive(p.message);
    expect(f.service.paymentSource(site, t.id).outstandingOnly).toBe(true);
    expect(f.service.fundingDecisions(foreign, t.id)).toEqual([]);
    await f.scan(e.id);
    expect(f.service.admissionEvents(foreign)).toEqual([]);
    expect(f.service.admissionEvents(site)[0]).toMatchObject({ source: '/services/events', subject: t.id });
  });

  it('serialises last-seat contention, replay and an employee retry with a different key', async () => {
    const f = setup();
    const e = await f.publish();
    const key = randomUUID();
    const [one, two, same] = await Promise.allSettled([f.book(e.id, employee, key), f.book(e.id, other), f.book(e.id, employee, key)]);
    expect(one.status).toBe('fulfilled');
    expect(two).toMatchObject({ status: 'rejected', reason: { code: 'CONFLICT' } });
    expect(same).toEqual(one);
    await expect(f.book(e.id, employee)).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(f.book('different', employee, key)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    const view = await f.call(employee, 'listMyEventRegistrations', {});
    expect(view.items).toHaveLength(1);
    expect(await f.call(employee, 'getEventOperation', { id: key, operation: 'registerForEvent' }))
      .toEqual({ id: key, outcome: { status: 'COMMITTED', resourceId: view.items[0].id, version: 1 } });
    await expect(f.call(other, 'getEventRegistration', { id: view.items[0].id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    f.revoked.add(employee.grantId);
    await expect(f.book(e.id, employee, key)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it.each([[0, 0, 0], [20000, 5000, 4000], [20000, 20000, 0]])(
    'requires complete verified funding for price %i, benefit %i, discount %i', async (pricePaise, benefit, discount) => {
      const f = setup();
      const e = await f.publish({ pricePaise });
      const t = await f.book(e.id);
      await expect(f.scan(e.id)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      const payment = f.evidence(t, benefit, discount);
      f.service.receive(payment.message);
      f.service.receive(payment.message);
      f.service.receive({ ...payment.message, id: randomUUID() });
      expect(f.service.fundingDecisions(site, t.id)).toMatchObject([{ decision: 'COMMITTED', id: payment.intent.obligationId }]);
      expect(await f.call(employee, 'getEventRegistration', { id: t.id })).toMatchObject({ state: 'CONFIRMED', version: 2 });
      const key = randomUUID();
      const [a, b] = await Promise.all([f.scan(e.id, 'north', owner, key), f.scan(e.id, 'east')]);
      expect([a.decision, b.decision].sort()).toEqual(['ADMITTED', 'DUPLICATE']);
      expect(await f.scan(e.id, 'north', owner, key)).toEqual(a);
      const outbox = f.service.admissionEvents(site);
      expect(outbox).toHaveLength(1);
      expect(outbox[0].data).toEqual({ eventId: e.id, organiserId: 'promoter', doorId: 'north' });
      expect(JSON.stringify(outbox)).not.toContain('campus-pass');
      await expect(f.call(employee, 'cancelEventRegistration', { id: t.id, expectedVersion: 3 }))
        .rejects.toMatchObject({ code: 'CONFLICT' });
    },
  );

  it('recognises only the unexpired presentation already admitted when the pass reader reports a replay', async () => {
    let consumed = false;
    const f = setup({ verifyPass: async (_actor, input, scanId) => {
      if (consumed || input.presentationRef !== 'campus-pass') throw new ServiceError('CONFLICT');
      consumed = true;
      return { ...site, eventId: input.eventId, doorId: input.doorId, personId: employee.principal,
        validation: { validationId: scanId, purpose: 'EVENT', kind: 'EMPLOYEE', expiresAt: iso(30000), version: 1 } };
    } });
    const e = await f.publish();
    const another = await f.publish({ eventRef: 'another' });
    const ticket = await f.book(e.id);
    f.service.receive(f.evidence(ticket).message);
    const otherDoor = actor('organiser', 'door-two', owner.resource);
    await expect(f.scan(e.id, 'north', owner, undefined, 'unrelated-pass')).rejects.toMatchObject({ code: 'CONFLICT' });
    const admitted = await f.scan(e.id);
    expect(admitted.decision).toBe('ADMITTED');
    await expect(f.scan(e.id)).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(f.scan(e.id, 'north', otherDoor)).rejects.toMatchObject({ code: 'CONFLICT' });
    const reply = await f.scan(e.id, 'east', otherDoor);
    expect(reply).toEqual({ ...admitted, decision: 'DUPLICATE' });
    await expect(f.scan(another.id, 'east', otherDoor)).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(f.scan(e.id, 'east', otherDoor, undefined, 'unrelated-pass')).rejects.toMatchObject({ code: 'CONFLICT' });
    f.revoked.add(employee.grantId);
    await expect(f.scan(e.id, 'east', otherDoor)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    f.revoked.clear();
    f.time(30000);
    await expect(f.scan(e.id, 'east', otherDoor)).rejects.toMatchObject({ code: 'EXPIRED' });
    expect(f.service.admissionEvents(site)).toHaveLength(1);
  });

  it('rejects stale versions, wrong event, door, shift, holder, invalid scope and expiry', async () => {
    const f = setup();
    const e = await f.publish();
    const otherEvent = await f.publish({ eventRef: 'different' });
    const t = await f.book(e.id);
    f.service.receive(f.evidence(t).message);
    for (const denied of [
      f.scan(e.id, 'unknown'), f.scan(e.id, 'north', { ...owner, shiftId: undefined }),
      f.scan(e.id, 'north', owner, undefined, 'another-pass'), f.scan(otherEvent.id),
      f.scan(e.id, 'north', actor('organiser', 'o', 'different')),
      f.scan(e.id, 'north', actor('lobby-manager', 'lobby', otherEvent.id)),
      f.scan(e.id, 'north', actor('reception', 'desk', e.id)),
    ]) await expect(denied).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(f.call(employee, 'cancelEventRegistration', { id: t.id, expectedVersion: 1 }))
      .rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    f.time(810000);
    await expect(f.scan(e.id)).rejects.toMatchObject({ code: 'EXPIRED' });
    f.time(900000);
    await expect(f.scan(e.id)).rejects.toMatchObject({ code: 'EXPIRED' });
    expect(f.service.admissionEvents(site)).toHaveLength(0);
  });

  it('expires at the deadline, reuses inventory and compensates a late capture only once', async () => {
    const f = setup();
    const e = await f.publish();
    const old = await f.book(e.id);
    const payment = f.evidence(old);
    f.time(60000);
    f.service.expireHolds();
    expect((await f.book(e.id, other)).state).toBe('HELD');
    f.service.receive(payment.message);
    f.service.receive({ ...payment.message, id: randomUUID() });
    expect(await f.call(employee, 'getEventRegistration', { id: old.id }))
      .toMatchObject({ state: 'EXPIRED', funding: 'REVERSAL_PENDING' });
    expect(f.service.fundingDecisions(site, old.id)).toMatchObject([{ decision: 'EXPIRED' }]);
    await expect(f.scan(e.id)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('rejects mismatched obligations, stale evidence, invalid producers and conflicting event IDs', async () => {
    const f = setup();
    const t = await f.book((await f.publish()).id);
    const p = f.evidence(t);
    expect(() => f.service.receive({ ...p.message, source: 'unknown' })).toThrow('FORBIDDEN');
    expect(() => f.service.receive({ ...p.message, campusid: 'other' })).toThrow('NOT_FOUND');
    expect(() => f.service.receive({ ...p.message, entityversion: 3 })).toThrow('UNAVAILABLE');
    p.intent.cashDuePaise -= 1;
    expect(() => f.service.receive(p.message)).toThrow('CONFLICT');
    p.intent.cashDuePaise += 1;
    f.service.receive(p.message);
    expect(() => f.service.receive({ ...p.message, data: {} })).toThrow('CONFLICT');
    expect(() => f.service.receive({ ...p.message, id: randomUUID(), subject: 'foreign',
      data: { ...p.message.data, obligationId: 'foreign' } })).toThrow('CONFLICT');
  });

  it('voids an unused ticket on an authoritative reversal before a delayed confirmation', async () => {
    const f = setup();
    const t = await f.book((await f.publish()).id);
    const p = f.evidence(t);
    p.intent.status = 'REVERSED';
    p.intent.version = 3;
    p.receipt.refundedCashPaise = p.receipt.cashPaise;
    f.service.receive(message('funding.reversed', p.intent.obligationId,
      { ...p.message.data, reversalId: 'refund', extent: 'FULL' }, 3));
    f.service.receive(p.message);
    expect(await f.call(employee, 'getEventRegistration', { id: t.id }))
      .toMatchObject({ state: 'CANCELLED', funding: 'REVERSED' });
    expect(f.service.fundingDecisions(site, t.id)).toHaveLength(0);
    await expect(f.scan(t.eventId)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('releases a cancelled paid ticket and rejects entry even if a reversal message is missing', async () => {
    const f = setup();
    const e = await f.publish({ capacity: 2 });
    const t = await f.book(e.id);
    const p = f.evidence(t);
    f.service.receive(p.message);
    expect(await f.call(employee, 'cancelEventRegistration', { id: t.id, expectedVersion: 2 }))
      .toMatchObject({ state: 'CANCELLED', funding: 'REVERSAL_PENDING' });
    expect(f.service.fundingDecisions(site, t.id).map(i => i.decision)).toEqual(['COMMITTED', 'CANCELLED']);
    await expect(f.scan(e.id)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const next = await f.book(e.id);
    const p2 = f.evidence(next);
    f.service.receive(p2.message);
    p2.intent.status = 'PARTIALLY_REVERSED';
    p2.intent.version++;
    p2.receipt.refundedCashPaise = 1;
    await expect(f.scan(e.id)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await f.call(employee, 'getEventRegistration', { id: next.id }))
      .toMatchObject({ state: 'CANCELLED', funding: 'PARTIAL' });
  });
});

describe('PRD-27 and W-24 · organiser isolation and recovery', () => {
  it('preserves agreed terms and one payout through a later schedule change and partial refund', async () => {
    const f = setup();
    const e = await f.publish();
    const t = await f.book(e.id);
    const payment = f.evidence(t);
    f.service.receive(payment.message);
    await f.scan(e.id);
    f.time(2 * 86400000 + 1500000);
    payment.receipt.payoutId = 'payout-1';
    payment.receipt.settledAt = iso(2 * 86400000 + 1300000);
    payment.intent.version = 3;
    payment.intent.status = 'COMMITTED';
    expect(await f.call(owner, 'getOrganiserTerms', {})).toEqual(updatedTerms);
    const result = await f.call(finance, 'getOrganiserEventSales', { id: e.id });
    expect(result).toMatchObject({ bookedCount: 1, grossPaise: 20000, items: [
      { registrationId: t.id, state: 'ADMITTED', receipt: {
        terms, partnerPayablePaise: 16000, payoutId: 'payout-1', settledAt: payment.receipt.settledAt,
      } },
    ] });
    expect(JSON.stringify(result)).not.toContain(employee.principal);
    payment.intent.version++;
    payment.intent.status = 'PARTIALLY_REVERSED';
    payment.receipt.refundedCashPaise = 500;
    payment.receipt.partnerPayablePaise = 15600;
    f.service.receive(message('funding.reversed', payment.intent.obligationId,
      { ...payment.message.data, reversalId: 'adjustment-1', extent: 'PARTIAL' }, 4));
    expect((await f.call(owner, 'getOrganiserEventSales', { id: e.id })).items[0])
      .toMatchObject({ state: 'ADMITTED', funding: 'PARTIAL', receipt: {
        terms, partnerPayablePaise: 15600, refundedCashPaise: 500, payoutId: 'payout-1',
      } });
    expect(f.service.admissionEvents(site)).toHaveLength(1);
  });

  it('keeps funded bookings, split terms and due dates private from another organiser on the same campus', async () => {
    const f = setup();
    const ownerB = actor('organiser', 'staff-b', 'other-org');
    const eventA = await f.publish();
    const eventB = await f.call(ownerB, 'createCampusEvent', { ...proposal, eventRef: 'other-show', title: 'Comedy night' });
    const ticket = await f.book(eventA.id);
    const paid = f.evidence(ticket);
    f.service.receive(paid.message);
    expect((await f.call(owner, 'getOrganiserEventSales', { id: eventA.id })).items)
      .toMatchObject([{ registrationId: ticket.id, receipt: { partnerPayablePaise: 16000,
        dueAt: paid.receipt.dueAt, terms: { partnerShareBps: 8000 } } }]);
    expect((await f.call(ownerB, 'listCampusEvents', {})).items).toEqual([eventB]);
    expect((await f.call(ownerB, 'getOrganiserEventSales', { id: eventB.id })).items).toEqual([]);
    await expect(f.call(ownerB, 'getOrganiserEventSales', { id: eventA.id })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(f.scan(eventA.id, 'north', ownerB)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.service.admissionEvents(site)).toEqual([]);
  });

  it('isolates tenant, campus, role, grant and organiser including reports, cursors and replays', async () => {
    const f = setup();
    const key = randomUUID();
    const e = await f.call(owner, 'createCampusEvent', proposal, key);
    const unassigned = actor('organiser', 'foreign', 'other-org');
    for (const a of [{ ...owner, tenant: 'tenant-b' }, { ...owner, campus: 'campus-b' }, unassigned]) {
      expect((await f.call(a, 'listCampusEvents', {})).items).toEqual([]);
      expect((await f.call(a, 'getEventOperation', { id: key, operation: 'createCampusEvent' })).outcome.status)
        .toBe('MISSING');
      await expect(f.call(a, 'getOrganiserEventSales', { id: e.id })).rejects.toThrow();
      await expect(f.call(a, 'cancelCampusEvent', { id: e.id, expectedVersion: 1 })).rejects.toThrow();
    }
    await expect(f.publish()).rejects.toThrow('CONFLICT');
    await expect(f.publish({ venueId: 'invalid', eventRef: 'unapproved' })).rejects.toThrow('FORBIDDEN');
    await expect(f.publish({ eventRef: 'invalid', doorIds: ['north', 'north'] })).rejects.toThrow('INVALID_INPUT');
    await expect(f.call(employee, 'getOrganiserTerms', {})).rejects.toThrow('FORBIDDEN');
    await expect(f.call({ ...employee, resource: other.principal }, 'listCampusEvents', {})).rejects.toThrow('FORBIDDEN');
    await expect(f.call({ ...owner, permissions: [] }, 'createCampusEvent', proposal, key)).rejects.toThrow('FORBIDDEN');
    expect((await f.call(actor('lobby-manager', 'staff', e.id), 'listCampusEvents', {})).items).toEqual([e]);
    const publications = Array.from({ length: 50 }, (_, i) => f.publish({ eventRef: 'e-' + i }));
    await Promise.all(publications);
    const page = await f.call(owner, 'listCampusEvents', {});
    expect(page.items).toHaveLength(50);
    expect(page.nextCursor).toBeTruthy();
    const cursor = { cursor: page.nextCursor };
    expect((await f.call(owner, 'listCampusEvents', cursor)).items).toHaveLength(1);
    await expect(f.call(finance, 'listCampusEvents', cursor)).rejects.toThrow('FORBIDDEN');
    await f.call(owner, 'cancelCampusEvent', { id: e.id, expectedVersion: 1 });
    await expect(f.call(owner, 'listCampusEvents', cursor)).rejects.toThrow('FORBIDDEN');
  });

  it('rechecks event cancellation and shift validity during an asynchronous reader check', async () => {
    for (const change of ['cancel', 'shift']) {
      const reader = deferred<PassEvidence | undefined>();
      const started = deferred<void>();
      const f = setup({ verifyPass: async () => { started.resolve(); return reader.promise; } });
      const e = await f.publish();
      const t = await f.book(e.id);
      f.service.receive(f.evidence(t).message);
      const key = randomUUID();
      const pending = f.scan(e.id, 'north', owner, key);
      await started.promise;
      expect((await f.call(owner, 'getEventOperation', { id: key, operation: 'validateEventTicket' })).outcome)
        .toEqual({ status: 'PENDING' });
      if (change === 'cancel') await f.call(owner, 'cancelCampusEvent', { id: e.id, expectedVersion: 1 });
      else f.revoked.add(owner.grantId);
      reader.resolve(await f.check(owner, { eventId: e.id, doorId: 'north', expectedVersion: 1, presentationRef: 'x' }, key));
      await expect(pending).rejects.toThrow(change === 'cancel' ? 'CONFLICT' : 'FORBIDDEN');
      expect(f.service.admissionEvents(site)).toEqual([]);
      if (change === 'cancel') {
        expect((await f.call(employee, 'getEventRegistration', { id: t.id })).state).toBe('CANCELLED');
        expect((await f.call(owner, 'getEventOperation', { id: key, operation: 'validateEventTicket' })).outcome)
          .toEqual({ status: 'REVIEW' });
      }
    }
  });

  it('recovers a committed scan under a fresh assigned duty without a second effect', async () => {
    const f = setup({ canReconcile: a => a.principal === 'replacement' });
    const e = await f.publish();
    const t = await f.book(e.id);
    f.service.receive(f.evidence(t).message);
    const key = randomUUID();
    const input = { id: key, operation: 'validateEventTicket' as const };
    expect((await f.call(owner, 'getEventOperation', input)).outcome.status).toBe('MISSING');
    await f.scan(e.id, 'north', owner, key);
    const replacement = actor('lobby-manager', 'replacement', e.id);
    expect((await f.call(replacement, 'getEventOperation', input)).outcome)
      .toMatchObject({ status: 'SCANNED', decision: 'ADMITTED', eventId: e.id });
    expect((await f.call(actor('lobby-manager', 'unassigned', e.id), 'getEventOperation', input)).outcome.status)
      .toBe('MISSING');
    await expect(f.scan(e.id, 'north', { ...owner, shiftId: 'different' }, key)).rejects.toThrow('FORBIDDEN');
    expect(f.service.admissionEvents(site)).toHaveLength(1);
  });

  it('revokes only the affected employment or grant and releases its inventory', async () => {
    const f = setup();
    const e = await f.publish();
    const t = await f.book(e.id);
    const p = f.evidence(t);
    f.service.receive(message('identity.employee.offboarded', 'unrelated',
      { principalId: employee.principal, employmentId: 'unrelated' }));
    expect((await f.call(employee, 'getEventRegistration', { id: t.id })).state).toBe('HELD');
    f.service.receive(message('identity.employee.offboarded', employee.resource,
      { principalId: employee.principal, employmentId: 'employment-' + employee.principal }));
    f.service.receive(p.message);
    await expect(f.call(employee, 'getEventRegistration', { id: t.id })).rejects.toThrow('FORBIDDEN');
    expect(f.service.fundingDecisions(site, t.id)).toMatchObject([{ decision: 'CANCELLED' }]);
    expect((await f.book(e.id, other)).state).toBe('HELD');
    f.service.receive(message('identity.grant.revoked', other.grantId,
      { principalId: other.principal, grantId: other.grantId }));
    await expect(f.call(other, 'listMyEventRegistrations', {})).rejects.toThrow('FORBIDDEN');
    expect((await f.call(owner, 'getOrganiserEventSales', { id: e.id })).items.map(i => i.state))
      .toEqual(['CANCELLED', 'CANCELLED']);
  });

  it('fails closed when a required adapter is unavailable, including timeout and stale approval', async () => {
    await expect(setup({ isCurrent: undefined }).publish()).rejects.toThrow('UNAVAILABLE');
    await expect(setup({ isCurrent: () => { throw new Error('internal'); } }).publish()).rejects.toThrow('UNAVAILABLE');
    await expect(setup({ termsAt: () => undefined }).publish()).rejects.toThrow('UNAVAILABLE');
    const f = setup({ verifyPass: async () => { throw new Error('lost reply'); } });
    const e = await f.publish();
    const t = await f.book(e.id);
    const payment = f.evidence(t);
    f.revoked.add(employee.grantId);
    f.service.receive(payment.message);
    expect(f.service.fundingDecisions(site, t.id)).toMatchObject([{ decision: 'CANCELLED' }]);
    const key = randomUUID();
    await expect(f.scan(e.id, 'north', owner, key)).rejects.toThrow('UNKNOWN_OUTCOME');
    expect((await f.call(owner, 'getEventOperation', { id: key, operation: 'validateEventTicket' })).outcome)
      .toEqual({ status: 'REVIEW' });
    expect(f.service.admissionEvents(site)).toHaveLength(0);
  });
});
