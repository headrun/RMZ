import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { version as schemaVersion, type Authority } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/visitors-and-parcels';
import { createService, type Options, type Validation } from '../src/index.ts';
import type { Input, Output } from '../src/common.ts';

const site = { tenant: 'tenant-a', campus: 'campus-a' };
const start = Date.parse('2027-02-11T07:00:00Z');
const window = { startsAt: new Date(start - 1000).toISOString(), endsAt: new Date(start + 3_600_000).toISOString() };
const period = { from: window.startsAt, until: window.endsAt };
const guests = [
  { guestId: 'guest1', channel: 'WHATSAPP' as const }, { guestId: 'guest2', channel: 'EMAIL' as const },
];
const meeting = { ...window, invitationId: 'invitation', meetingPlaceId: 'room', guests };
const role = (principal: string, role: string, resource = 'tower', shiftId?: string): Authority => ({
  ...site, principal, resource, role, shiftId,
  permissions: Object.values(domain.operations).map(op => op.permission),
  sessionId: 'session-' + principal, grantVersion: 1, grantId: 'grant-' + principal,
});
const host = role('host', 'employee');
const admin = role('admin', 'tenant-admin');
const desk = role('desk', 'reception', 'tower', 'first');
const incoming = role('desk2', 'reception', 'tower', 'second');
const guard = role('guard', 'guard', 'gate', 'first');
const recipient = role('employee', 'employee');
const receipt = { locationId: 'desk', recipientId: recipient.principal, consignmentId: 'shipment', action: 'RECEIVE' as const };
const duty = (id: string, expectedVersion: number) => ({ id, expectedVersion });
const assertCode = (result: Promise<unknown>, code = 'FORBIDDEN') => expect(result).rejects.toMatchObject({ code });

function fixture(overrides: Options = {}) {
  let clock = start;
  const scans = new Map<string, Validation>();
  const codes: string[] = [];
  const revoked = new Set<string>();
  const service = createService({
    now: () => clock, active: actor => !revoked.has(actor.principal),
    isHostActive: actor => !revoked.has(actor.hostId),
    resolveMeetingPlace: req => req.meetingPlaceId === 'room' ? 'tower' : undefined,
    resolveGuest: g => g.guestId === 'blocked' ? 'INELIGIBLE' : g.guestId === 'guest2' ? 'NEEDS_APPROVAL' : 'ELIGIBLE',
    resolveVisitorValidation: v => scans.get(v.validationId),
    verifyBooking: b => b.subjectRef === 'carrier',
    resolveLocation: req => req.locationId === 'desk' ? { resource: 'tower', role: 'reception' }
      : { resource: 'gate', role: 'guard' },
    isRecipientActive: r => r.recipientId === recipient.principal,
    resolveAssignment: a => a.incomingAssignmentId === 'assignment' ? incoming : undefined,
    sealPickupCode: info => { codes.push(info.pickupCode); return 'sealed-' + codes.length; },
    verifyRecipient: r => r.recipientProofId === 'valid-proof',
    successor: actor => actor.principal === incoming.principal && actor.shiftId === incoming.shiftId,
    reconcileMissing: () => ({ state: 'NOT_RECEIVED' }),
    ...overrides,
  });
  async function call<K extends keyof typeof domain.operations>(
    actor: Authority, operation: K, input: Input<K>, operationId: string = randomUUID(),
  ): Promise<Output<K>> {
    const result = await service.dispatch({
      tenant: actor.tenant, campus: actor.campus, authority: actor, input,
      domain: domain.name, operation, correlationId: randomUUID(), operationId,
    });
    return domain.operations[operation].output.parse(result) as Output<K>;
  }
  async function invite() {
    const { id, members } = await call(host, 'createVisit', meeting);
    const { memberId, guestId } = members[0];
    const visitor = role(guestId, 'visitor', memberId);
    const { entitlementId, version } = service.lookupVisitEntitlement({ ...site, memberId });
    const valid: Validation = { kind: 'VISITOR', purpose: 'RECEPTION', readerId: 'front', scanId: 'scan',
      memberId, entitlementId, version };
    scans.set('scan', valid);
    scans.set('gate-scan', { ...valid, purpose: 'GATE', readerId: 'entry', scanId: 'gate-scan' });
    const checkIn = { memberId, id, expectedVersion: version, validationId: 'scan' };
    return { id, members, memberId, visitor, checkIn, valid };
  }
  async function issue() {
    const { id } = await call(desk, 'logParcel', receipt);
    await call(recipient, 'decideParcelRelease', { ...duty(id, 1), decision: 'APPROVED' });
    await call(recipient, 'requestParcelPickupCode', { ...duty(id, 2), reason: 'INITIAL' });
    return { ...duty(id, 3), pickupCode: codes[0], recipientProofId: 'valid-proof', locationId: 'desk' };
  }
  return { service, call, invite, issue, scans, codes, revoked, advance: (ms: number) => { clock += ms; } };
}

describe('PRD-10 • W-03, W-04, W-06 and W-13', () => {
  it('translates an employment grant through current assignment and distinguishes issue from delivery', async () => {
    const employee = { ...host, resource: 'employment' };
    const { call } = fixture({
      assignedResource: (actor, resource) => actor.resource === 'employment' && resource === 'tower',
      invitationDelivery: () => 'DELIVERED',
    });
    const visit = await call(employee, 'createVisit', meeting);
    expect(visit.members[0].delivery).toBe('QUEUED');
    const listed = await call(employee, 'listExpectedVisitors', period);
    expect(listed.visits[0].members.map(m => m.delivery)).toEqual(['DELIVERED', 'HELD']);
    await assertCode(call({ ...employee, resource: 'other' }, 'createVisit', meeting));
    await assertCode(call({ ...desk, resource: 'employment' }, 'checkOutVisitor', {
      id: visit.id, memberId: visit.members[0].memberId, expectedVersion: 1,
    }));
  });
  it('checks the writer again after dispatch and blocks a grant revoked before execution', async () => {
    const { call, service, revoked } = fixture();
    const pending = call(host, 'createVisit', meeting);
    revoked.add(host.principal);
    await assertCode(pending);
    expect(service.notificationIntents()).toEqual([]);
    expect((await call(desk, 'listExpectedVisitors', period)).visits).toEqual([]);
    const unavailable = fixture({ active: () => { throw new Error('writer unavailable'); } });
    await assertCode(unavailable.call(host, 'createVisit', meeting), 'UNAVAILABLE');
  });
  it('keeps an uncertain invitation intact and reissues only a settled member to a new intent', async () => {
    let receipt: 'QUEUED' | 'UNKNOWN' | 'FAILED' | 'DELIVERED' = 'QUEUED';
    const { call, service, invite } = fixture({ invitationDelivery: () => receipt });
    const { id, memberId } = await invite();
    const resend = { id, memberId, expectedVersion: 1, channel: 'EMAIL' as const };
    const initial = service.notificationIntents();
    await assertCode(call(host, 'reissueVisitMember', resend), 'CONFLICT');
    receipt = 'UNKNOWN';
    await assertCode(call(host, 'reissueVisitMember', resend), 'CONFLICT');
    expect(service.notificationIntents()).toEqual(initial);
    receipt = 'FAILED';
    await assertCode(call({ ...host, grantId: 'new-grant' }, 'reissueVisitMember', resend));
    expect(await call(host, 'reissueVisitMember', resend)).toMatchObject({ version: 2, delivery: 'QUEUED', channel: 'EMAIL' });
    const issued = service.notificationIntents();
    expect(issued).toHaveLength(1);
    expect(issued[0].intentId).not.toBe(initial[0].intentId);
    receipt = 'DELIVERED';
    expect((await call(host, 'listExpectedVisitors', period)).visits[0].members.map(m => m.delivery))
      .toEqual(['DELIVERED', 'HELD']);
  });
  it.each(['identity.grant.revoked', 'identity.employee.offboarded'])('cleans only verified host grants on %s and deduplicates replay', async type => {
    const { service, call, invite } = fixture({ revokedGrants: () => [host.grantId] });
    const { memberId } = await invite();
    const other = { ...host, grantId: 'independent' };
    const control = await call(other, 'createVisit', { ...meeting, invitationId: 'control' });
    const gateHost = { ...host, resource: 'gate' };
    await call(gateHost, 'preapproveVehicleVisit', {
      ...window, gateId: 'gate', bookingId: 'b', kind: 'CAB', subjectRef: 'carrier',
    });
    const grant = type === 'identity.grant.revoked';
    const event = {
      specversion: '1.0', schemaversion: schemaVersion, id: randomUUID(), type,
      source: '/services/identity-and-tenancy', tenantid: site.tenant, campusid: site.campus,
      subject: grant ? host.grantId : 'employment', time: window.startsAt, entityversion: 2,
      datacontenttype: 'application/json', correlationid: randomUUID(), causationid: randomUUID(),
      data: { principalId: host.principal, ...(grant ? { grantId: host.grantId } : { employmentId: 'employment' }) },
    };
    expect(() => service.consumeIdentityEvent({ ...event, source: 'external' })).toThrow('FORBIDDEN');
    expect(service.consumeIdentityEvent(event)).toEqual({ duplicate: false });
    expect(service.consumeIdentityEvent(event)).toEqual({ duplicate: true });
    expect(() => service.consumeIdentityEvent({ ...event, entityversion: 3 })).toThrow('CONFLICT');
    expect(() => service.lookupVisitEntitlement({ ...site, memberId })).toThrow('FORBIDDEN');
    await assertCode(call(host, 'createVisit', { ...meeting, invitationId: 'new' }));
    expect((await call(guard, 'listVehiclePreapprovals', {})).permits).toEqual([]);
    expect(service.lookupVisitEntitlement({ ...site, memberId: control.members[0].memberId }).visitId).toBe(control.id);
  });
  it('reviews the batch before issue, queues only eligible guests and permits a fresh re-invitation', async () => {
    const { service, call } = fixture();
    const invalid = [...guests, guests[0], { guestId: 'blocked', channel: 'SMS' as const }];
    expect((await call(host, 'reviewVisitRoster', { guests: invalid })).issues).toEqual([
      { row: 3, reason: 'DUPLICATE' }, { row: 4, reason: 'INELIGIBLE' },
    ]);
    await assertCode(call(host, 'createVisit', { ...meeting, guests: invalid }), 'INVALID_INPUT');
    expect(service.notificationIntents()).toEqual([]);
    const { id, members } = await call(host, 'createVisit', meeting);
    expect(members.map(m => m.state)).toEqual(['EXPECTED', 'PENDING_APPROVAL']);
    expect(service.notificationIntents()).toHaveLength(1);
    const pending = { id, memberId: members[1].memberId, expectedVersion: 1 };
    await assertCode(call(host, 'approveVisitMember', pending));
    await assertCode(call({ ...admin, tenant: 'b' }, 'approveVisitMember', pending));
    await assertCode(call({ ...admin, resource: 'other' }, 'approveVisitMember', pending));
    expect(await call(admin, 'approveVisitMember', pending)).toMatchObject({ delivery: 'QUEUED', version: 2 });
    expect(service.notificationIntents()).toHaveLength(2);
    await assertCode(call(host, 'createVisit', meeting), 'CONFLICT');
    expect((await call(host, 'createVisit', { ...meeting, invitationId: 'reinvite' })).id).not.toBe(id);
    const revoked = await call(host, 'revokeVisitMember', { ...pending, expectedVersion: 2 });
    expect(revoked.state).toBe('REVOKED');
    expect(() => service.lookupVisitEntitlement({ ...site, memberId: pending.memberId })).toThrow('FORBIDDEN');
  });

  it('denies forged check-ins and isolates agenda rows, links, campuses, tenants and shifts', async () => {
    const { service, call, invite, scans, revoked } = fixture();
    const { id, memberId, checkIn, visitor, valid } = await invite();
    const itinerary = await call(visitor, 'getVisitorItinerary', { id, memberId });
    expect(itinerary.entitlementId).toBe(valid.entitlementId);
    expect(itinerary).not.toHaveProperty('members');
    await assertCode(call({ ...visitor, principal: 'copied-link' }, 'getVisitorItinerary', { id, memberId }));
    await assertCode(call({ ...visitor, resource: 'm2' }, 'getVisitorItinerary', { id, memberId }));
    for (const actor of [{ ...desk, resource: 'other' }, { ...desk, tenant: 'b' }, { ...desk, campus: 'c' },
      role('other', 'employee')]) {
      await assertCode(call(actor, 'checkInVisitor', checkIn));
      expect((await call(actor, 'listExpectedVisitors', period)).visits).toEqual([]);
    }
    await assertCode(call({ ...desk, shiftId: undefined }, 'checkInVisitor', checkIn));
    await assertCode(call(desk, 'checkInVisitor', { ...checkIn, expectedVersion: 7 }), 'VERSION_CONFLICT');
    await assertCode(call(guard, 'checkInVisitor', { ...checkIn, validationId: 'gate-scan' }));
    await assertCode(call(desk, 'checkInVisitor', { ...checkIn, validationId: 'missing' }));
    scans.set('bad', { ...valid, entitlementId: 'another' });
    await assertCode(call(desk, 'checkInVisitor', { ...checkIn, validationId: 'bad' }));
    revoked.add(host.principal);
    await assertCode(call(desk, 'checkInVisitor', checkIn));
    expect(service.arrivalOutbox()).toEqual([]);
  });

  it('serializes 25 guests and races two desks, a gate and an identical retry for one host effect per arrival', async () => {
    const { service, call, scans, revoked } = fixture();
    const roster = Array.from({ length: 25 }, (_, i) => ({ guestId: 'row' + i, channel: 'SMS' as const }));
    const { id, members } = await call(host, 'createVisit', { ...meeting, guests: roster });
    const result = await Promise.all(members.slice(0, 18).map(async ({ memberId }) => {
      const { entitlementId, version } = service.lookupVisitEntitlement({ ...site, memberId });
      const scan: Validation = { memberId, kind: 'VISITOR', purpose: 'RECEPTION', entitlementId, version,
        readerId: 'desk', scanId: randomUUID() };
      scans.set(scan.scanId, scan);
      const command = { id, memberId, validationId: scan.scanId, expectedVersion: version };
      expect((await call(desk, 'resolveVisitorScan', { id: scan.scanId })).target).toMatchObject({ memberId, version });
      const op = randomUUID();
      const secondScan = randomUUID();
      scans.set(secondScan, { ...scan, scanId: secondScan });
      scans.set('gate-' + scan.scanId, { ...scan, purpose: 'GATE' });
      const [first, retry, second] = await Promise.all([
        call(desk, 'checkInVisitor', command, op), call(desk, 'checkInVisitor', command, op),
        call(incoming, 'checkInVisitor', { ...command, validationId: secondScan }),
        assertCode(call(guard, 'checkInVisitor', { ...command, validationId: 'gate-' + scan.scanId })),
      ]);
      expect(second).toEqual(first);
      expect(retry).toEqual(first);
      await assertCode(call(desk, 'checkInVisitor', { ...command, validationId: secondScan }, op), 'IDEMPOTENCY_CONFLICT');
      return { command, op };
    }));
    const events = service.arrivalOutbox();
    expect(events).toHaveLength(18);
    expect(new Set(events.map(e => e.subject)).size).toBe(18);
    expect((await call(host, 'listExpectedVisitors', period)).visits[0]).toMatchObject({ totalMembers: 25, arrivalCount: 18 });
    expect(service.confirmArrival(events[0])).toMatchObject({ ...site, checkpoint: 'RECEPTION', hostId: 'host', version: 2 });
    events[0].data.hostId = 'forged';
    expect(() => service.confirmArrival(events[0])).toThrow('FORBIDDEN');
    revoked.add('desk');
    await assertCode(call(desk, 'checkInVisitor', result[0].command, result[0].op));
  });

  it('snapshots the explicit direct-entry fixture and keeps it out of pilot delivery', async () => {
    let enabled = true;
    const { service, call, invite } = fixture({
      syntheticDirectEntry: () => enabled ? { gateId: guard.resource, readerId: 'entry', version: 3 } : undefined,
    });
    const { checkIn } = await invite();
    enabled = false;
    await call(guard, 'checkInVisitor', { ...checkIn, validationId: 'gate-scan' });
    expect(service.arrivalOutbox()).toHaveLength(1);
    expect(() => service.confirmArrival(service.arrivalOutbox()[0])).toThrow('FORBIDDEN');
  });

  it('lets checkout win a race, ends pass issuance and restricts residual access to one freshly verified order', async () => {
    let open = true;
    const { service, call, invite } = fixture({
      resolveOutstanding: req => req.kind === 'ORDER' && req.resourceId === 'prepaid'
        ? { ...req, open, expiresAt: window.endsAt, version: 2, openedAt: window.startsAt } : undefined,
    });
    const { id, memberId, checkIn, visitor } = await invite();
    const status = { id, memberId, kind: 'ORDER' as const, resourceId: 'prepaid' };
    const guest = { ...visitor, resource: status.resourceId };
    await assertCode(call(guest, 'getOutstandingVisitService', status));
    const [checkout] = await Promise.all([
      call(desk, 'checkOutVisitor', { id, memberId, expectedVersion: 1 }),
      assertCode(call(incoming, 'checkInVisitor', checkIn)),
    ]);
    expect(checkout.state).toBe('CHECKED_OUT');
    expect(service.arrivalOutbox()).toHaveLength(0);
    await assertCode(call(visitor, 'getVisitorItinerary', { id, memberId }));
    expect(() => service.lookupVisitEntitlement({ ...site, memberId })).toThrow('FORBIDDEN');
    await assertCode(call(guest, 'getOutstandingVisitService', { ...status, resourceId: 'other' }));
    expect(await call(guest, 'getOutstandingVisitService', status)).toMatchObject({ version: 2 });
    open = false;
    await assertCode(call(guest, 'getOutstandingVisitService', status));
  });

  it('rejects stale scans, cross-actor cursors, missing dependencies and absent authority', async () => {
    const { call, advance, invite } = fixture();
    const { checkIn } = await invite();
    for (let i = 1; i <= 50; i++) await call(host, 'createVisit', { ...meeting, invitationId: 'invite' + i });
    const { nextCursor: cursor } = await call(host, 'listExpectedVisitors', period);
    expect(cursor).toBeDefined();
    await assertCode(call(desk, 'listExpectedVisitors', { ...period, cursor }), 'INVALID_INPUT');
    expect((await call(host, 'listExpectedVisitors', { ...period, cursor })).visits).toHaveLength(1);
    advance(3_600_000);
    await assertCode(call(desk, 'checkInVisitor', checkIn), 'EXPIRED');
    await assertCode(fixture({ active: undefined }).call(host, 'createVisit', meeting), 'UNAVAILABLE');
    await assertCode(fixture({ resolveGuest: undefined }).call(host, 'createVisit', meeting), 'UNAVAILABLE');
    await assertCode(createService().dispatch({ ...site, operation: 'createVisit', domain: domain.name, correlationId: 'c',
      input: meeting }), 'UNAUTHENTICATED');
  });
});

describe('PRD-11 • W-14', () => {
  it.each(['CAB', 'COURIER'] as const)('admits one live %s at its gate, denies wrong subjects and revoked or expired bookings', async kind => {
    const { call, scans, advance } = fixture();
    const employee = { ...host, resource: 'gate' };
    const booking = { ...window, gateId: 'gate', bookingId: 'booking', kind, subjectRef: 'carrier' };
    const permit = await call(employee, 'preapproveVehicleVisit', booking);
    await assertCode(call(employee, 'preapproveVehicleVisit', booking), 'CONFLICT');
    await assertCode(call(employee, 'preapproveVehicleVisit', { ...booking, subjectRef: 'bad' }));
    expect((await call(guard, 'listVehiclePreapprovals', {})).permits).toEqual([permit]);
    const sample: Validation = { kind, purpose: 'GATE', readerId: 'reader', scanId: 'gate-scan', entitlementId: permit.id, version: 1 };
    scans.set('scan', sample);
    const admission = { ...duty(permit.id, 1), validationId: 'scan' };
    expect((await call(guard, 'resolveVisitorScan', { id: 'scan' })).target).toMatchObject({ id: permit.id });
    await assertCode(call({ ...guard, resource: 'gate2' }, 'admitPreapprovedVehicle', admission));
    await assertCode(call({ ...guard, campus: 'c2' }, 'admitPreapprovedVehicle', admission));
    expect((await call(guard, 'admitPreapprovedVehicle', admission)).state).toBe('ADMITTED');
    await assertCode(call(guard, 'admitPreapprovedVehicle', admission));
    const revoked = await call(employee, 'preapproveVehicleVisit', { ...booking, bookingId: 'cancel' });
    await call(employee, 'revokeVehiclePreapproval', duty(revoked.id, 1));
    scans.set('scan', { ...sample, entitlementId: revoked.id });
    await assertCode(call(guard, 'admitPreapprovedVehicle', { ...admission, id: revoked.id }));
    const expired = await call(employee, 'preapproveVehicleVisit', { ...booking, bookingId: 'expired' });
    scans.set('scan', { ...sample, entitlementId: expired.id });
    advance(3_600_000);
    await assertCode(call(guard, 'admitPreapprovedVehicle', { ...admission, id: expired.id }), 'EXPIRED');
  });
});

describe('PRD-12 • W-13 / §7.4', () => {
  it('does not turn missing local history after restart into permission to replay', async () => {
    const id = randomUUID();
    const saved = await fixture().call(desk, 'logParcel', receipt, id);
    expect(saved.state).toBe('HELD');
    const restarted = fixture({ reconcileMissing: undefined });
    await assertCode(restarted.call(incoming, 'getVisitorOperationStatus', { id }), 'UNKNOWN_OUTCOME');
    const review = fixture({ reconcileMissing: () => ({ state: 'REVIEW', caseId: 'case1' }) });
    expect(await review.call(incoming, 'getVisitorOperationStatus', { id })).toEqual({
      outcome: { state: 'REVIEW', caseId: 'case1' },
    });
  });
  it('retains an explicitly saved draft, separates eligible recovery from authority to collect and suppresses duplicate notice', async () => {
    const { call, service } = fixture();
    const op = randomUUID();
    expect(await call(incoming, 'getVisitorOperationStatus', { id: op })).toEqual({ outcome: { state: 'NOT_RECEIVED' } });
    const draft = await call(desk, 'logParcel', { ...receipt, action: 'SAVE_DRAFT' }, op);
    expect(draft.state).toBe('DRAFT');
    expect((await call(recipient, 'listParcels', {})).parcels).toEqual([]);
    expect(service.notificationIntents()).toHaveLength(0);
    await assertCode(call({ ...incoming, resource: 'other' }, 'getVisitorOperationStatus', { id: op }));
    await assertCode(call({ ...incoming, principal: 'other' }, 'getVisitorOperationStatus', { id: op }));
    expect(await call(incoming, 'getVisitorOperationStatus', { id: op })).toEqual({
      outcome: { state: 'COMMITTED', resultId: draft.id, version: 1 },
    });
    const held = await call(incoming, 'receiveParcelDraft', duty(draft.id, 1));
    expect(held.state).toBe('HELD');
    await assertCode(call(desk, 'logParcel', receipt), 'CONFLICT');
    await assertCode(call(recipient, 'requestParcelPickupCode', { ...duty(held.id, 2), reason: 'INITIAL' }));
    await assertCode(call(incoming, 'collectParcel', {
      ...duty(held.id, 2), locationId: 'desk', recipientProofId: 'valid-proof', pickupCode: '001234',
    }));
    await assertCode(call(host, 'decideParcelRelease', { ...duty(held.id, 2), decision: 'APPROVED' }));
    expect(service.notificationIntents().map(intent => intent.purpose)).toEqual(['PARCEL_RECEIVED']);
    expect((await call(recipient, 'listParcels', { parcelId: held.id })).parcels).toEqual([held]);
  });

  it('guards a gate receipt by scope and honours explicit employee refusal', async () => {
    const { call } = fixture();
    const atGate = { ...receipt, locationId: 'gate' };
    const employee = { ...recipient, resource: 'gate' };
    await assertCode(call(desk, 'logParcel', atGate));
    const { id } = await call(guard, 'logParcel', atGate);
    await assertCode(call(recipient, 'decideParcelRelease', { ...duty(id, 1), decision: 'APPROVED' }));
    await assertCode(call({ ...employee, tenant: 'b' }, 'decideParcelRelease', { ...duty(id, 1), decision: 'APPROVED' }));
    await call(employee, 'decideParcelRelease', { ...duty(id, 1), decision: 'DECLINED' });
    await assertCode(call(employee, 'requestParcelPickupCode', { ...duty(id, 2), reason: 'INITIAL' }));
    expect((await call({ ...guard, campus: 'c2' }, 'listParcels', {})).parcels).toHaveLength(0);
  });

  it('retires lost and expired codes, rate limits guesses and excludes the proof from results and audit', async () => {
    const { issue, codes, advance, service, call } = fixture();
    const input = await issue();
    const { id } = input;
    await call(recipient, 'requestParcelPickupCode', { ...duty(id, 3), reason: 'LOST' });
    expect(codes[1]).not.toEqual(input.pickupCode);
    for (let i = 0; i < 5; i++) await assertCode(call(desk, 'collectParcel', { ...input, expectedVersion: 4 }));
    await assertCode(call(desk, 'collectParcel', { ...input, expectedVersion: 4, pickupCode: codes[1] }), 'RATE_LIMITED');
    advance(600_001);
    await assertCode(call(desk, 'collectParcel', { ...input, expectedVersion: 4, pickupCode: codes[1] }), 'EXPIRED');
    await call(recipient, 'requestParcelPickupCode', { ...duty(id, 4), reason: 'EXPIRED' });
    await call(desk, 'collectParcel', { ...input, expectedVersion: 5, pickupCode: codes[2] });
    expect(service.parcelAudit().map(a => a.reason)).toEqual(expect.arrayContaining(['LOST', 'CODE_EXPIRED', 'EXPIRED', 'COLLECTED']));
    expect(JSON.stringify([service.parcelAudit(), service.notificationIntents()])).not.toContain('pickupCode');
  });

  it('requires named custody acceptance and one successful collection despite a lost acknowledgement and competing requests', async () => {
    const { issue, call, service } = fixture();
    const input = await issue();
    const { id } = input;
    const offered = await call(desk, 'offerParcelHandover', { ...duty(id, 3), incomingAssignmentId: 'assignment' });
    if (offered.custody.state !== 'OFFERED') throw new Error('expected explicit offer');
    const acceptance = { ...duty(id, 4), transferId: offered.custody.transferId };
    await assertCode(call({ ...incoming, shiftId: 'wrong' }, 'acceptParcelHandover', acceptance));
    await assertCode(call(desk, 'collectParcel', { ...input, expectedVersion: 4 }));
    await call(incoming, 'acceptParcelHandover', acceptance);
    const collect = { ...input, expectedVersion: 5 };
    await assertCode(call(desk, 'collectParcel', collect));
    await assertCode(call(incoming, 'collectParcel', { ...collect, locationId: 'gate' }));
    await assertCode(call(incoming, 'collectParcel', { ...collect, recipientProofId: 'unrelated' }));
    const op = randomUUID();
    const [first, second] = await Promise.allSettled([
      call(incoming, 'collectParcel', collect, op), call(incoming, 'collectParcel', collect),
    ]);
    if (first.status !== 'fulfilled') throw new Error('first collection failed');
    expect(second.status).toBe('rejected');
    expect(await call(incoming, 'getVisitorOperationStatus', { id: op })).toMatchObject({
      outcome: { state: 'COMMITTED', resultId: first.value.collectionId, version: 6 },
    });
    expect(await call(incoming, 'collectParcel', collect, op)).toEqual(first.value);
    await assertCode(call(incoming, 'collectParcel', { ...collect, expectedVersion: 6 }), 'CONFLICT');
    expect(service.parcelAudit().filter(a => a.reason === 'COLLECTED')).toHaveLength(1);
  });
});
