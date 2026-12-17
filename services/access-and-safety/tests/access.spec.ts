import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Authority } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/access-and-safety';
import { createService, type Options, type Site } from '../src/index.ts';
import type { Key, Input, Output, Scope } from '../src/model.ts';

const scope = { tenant: 'a', campus: 'one' };
const otherTenant = { tenant: 'b', campus: 'one' };
const otherCampus = { tenant: 'a', campus: 'two' };
const permissions = Object.values(domain.operations).map(op => op.permission);
const start = Date.parse('2026-12-16T03:30:00Z');
const time = (ms: number) => new Date(ms).toISOString();
function actor(role: string, principal: string, resource = principal, shiftId?: string): Authority {
  return {
    ...scope, role, principal, resource, permissions, sessionId: principal + '-session',
    grantId: principal + '-grant', grantVersion: 1, shiftId,
  };
}
const employee = actor('employee', 'employee1', 'job-employee1-grant');
const guest = actor('visitor', 'guest1');
const guard = actor('guard', 'g1', 'team', 'shift1');
const next = actor('guard', 'g2', 'team', 'shift2');
const gate = { ...guard, resource: 'gate' };
const desk = actor('reception', 'reception1', 'desk', 'desk-shift');
const reader = actor('access-reader', 'reader1', 'gate');
const supervisor = actor('supervisor', 'supervisor1', 'team', 'supervisor-shift');
const admin = actor('site-admin', 'admin1', 'one');
const drill = { campaignId: 'exercise', templateId: 'approved', templateVersion: 1, kind: 'DRILL' } as const;
const createSite = (binding: Scope): Site => ({
  ...binding, teamId: 'team', escalationMs: 15_000, locationMaxAgeMs: 180_000,
  readers: [
    { readerId: 'gate', principal: 'reader1', purpose: 'GATE', status: 'LIVE' },
    { readerId: 'desk', principal: 'reader2', purpose: 'RECEPTION', status: 'LIVE' },
    { readerId: 'lane', principal: 'reader3', purpose: 'PARKING', status: 'LIVE' },
    { readerId: 'turn', principal: 'reader4', purpose: 'TURNSTILE', status: 'LIVE' },
    { readerId: 'check', principal: 'reader5', purpose: 'VERIFY_ONLY', status: 'LIVE' },
  ],
  duties: [
    { dutyId: 'd1', principal: 'g1', shiftId: 'shift1', zoneId: 'zone1' },
    { dutyId: 'd2', principal: 'g2', shiftId: 'shift2', zoneId: 'zone2' },
  ],
  rounds: [{
    roundId: 'round', dutyId: 'd1', startsAt: time(start), dueAt: time(start + 30_000),
    checkpointIds: ['first', 'second'],
  }],
});
function fixture(overrides: Options = {}) {
  let clock = start;
  const inactive = new Set<string>();
  const offDuty = new Set<string>();
  const revoked = new Set<string>();
  const options: Options = {
    sites: [scope, otherTenant, otherCampus].map(createSite),
    now: () => clock,
    active: a => a.grantVersion === 1 && !inactive.has(a.grantId),
    onDuty: (_, d) => !offDuty.has(d.dutyId),
    entitlement: a => ({
      tenant: a.tenant, campus: a.campus, holder: a.principal, kind: a.role === 'employee' ? 'EMPLOYEE' : 'VISITOR',
      entitlementId: 'ent-' + a.principal, memberId: a.role === 'visitor' ? 'member' : undefined,
      employmentId: a.role === 'employee' ? 'job-' + a.grantId : undefined,
      version: 2, expiresAt: time(start + 86_400_000),
    }),
    eligible: subject => !revoked.has(subject.entitlementId),
    provision: () => ({ credentialId: randomUUID(), presentationRef: randomUUID(), expiresAt: time(clock + 60_000) }),
    verifyScan: (_, scan) => scan.scanId !== 'unverified',
    vehiclePresentation: (_, scan) => scan.presentationRef === 'courier' ? {
      ...scope, kind: 'COURIER', holder: 'driver', entitlementId: 'permit', version: 3, expiresAt: time(start + 60_000),
    } : undefined,
    passage: (_, input) => input.passageId !== 'forged' ? { occurredAt: time(clock), direction: 'IN' } : undefined,
    verifyCheckpoint: (_, input) => input.proofId !== 'fake',
    campaign: () => ({
      ...drill, expiresAt: time(start + 60_000), message: 'Synthetic drill only',
      recipients: [
        { ...scope, principal: employee.principal, cohort: 'PILOT' },
        { ...scope, principal: employee.principal, cohort: 'LEGACY' },
        { ...otherTenant, principal: 'legacy', cohort: 'LEGACY' },
        { ...scope, principal: guest.principal, cohort: 'ACTIVE_VISITOR' },
      ],
    }),
    ...overrides,
  };
  const service = createService(options);
  const call = <K extends Key>(a: Authority, op: K, input: Input<K>, operationId: string = randomUUID(), binding: Scope = a) =>
    service.dispatch({
      domain: domain.name, operation: op, authority: a, input, operationId, correlationId: randomUUID(),
      tenant: binding.tenant, campus: binding.campus,
    }) as Promise<Output<K>>;
  const issue = (a = employee, issuanceId: string = randomUUID(), medium: Input<'issueCampusCredential'>['medium'] = 'ROTATING_QR') =>
    call(a, 'issueCampusCredential', { issuanceId, medium });
  const scan = (a: Authority, presentationRef: string, scanId: string = randomUUID(), operationId?: string) =>
    call(a, 'validateCampusPass', { readerId: a.resource, scanId, presentationRef }, operationId);
  return { call, service, issue, scan, advance: (ms: number) => { clock += ms; }, inactive, revoked, offDuty };
}

describe('PRD-05 · W-14 · current authority, reader and physical passage', () => {
  it('fails closed with no live dependencies, stale grants, untrusted headers, invalid keys and unscoped duty', async () => {
    const request = { domain: domain.name, operation: 'listMyCampusEntries', ...scope, correlationId: 'c', input: {} };
    await expect(createService().dispatch(request)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    await expect(createService().dispatch({ ...request, authority: employee })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    const { call } = fixture();
    for (const wrong of [{ ...employee, resource: 'other' }, { ...employee, grantVersion: 0 }, { ...employee, permissions: [] }]) {
      await expect(call(wrong, 'listMyCampusEntries', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    for (const binding of [otherTenant, otherCampus]) {
      await expect(call(employee, 'listMyCampusEntries', {}, randomUUID(), binding)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    await expect(call({ ...guard, shiftId: undefined }, 'listIncidentAlerts', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(call(employee, 'createIncident', { signalId: 'signal' }, 'short')).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(fixture({ entitlement: undefined }).issue()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });

  it('uses one pass across representations with validation separate from passage and no ordinary gate feed', async () => {
    const { issue, scan, call, service } = fixture();
    const credentials = await Promise.all((['ROTATING_QR', 'NFC', 'APPLE_WALLET', 'GOOGLE_WALLET'] as const)
      .map(medium => issue(employee, randomUUID(), medium)));
    expect(new Set(credentials.map(c => c.passId)).size).toBe(1);
    const { presentationRef } = credentials[0];
    const op = randomUUID();
    const decision = await scan(gate, presentationRef, 'scan1', op);
    expect(await scan(gate, presentationRef, 'scan1')).toEqual(decision);
    await expect(scan(gate, presentationRef, 'scan2', op)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(scan(gate, presentationRef, 'scan2')).rejects.toMatchObject({ code: 'CONFLICT' });
    expect((await call(employee, 'listMyCampusEntries', {})).entries).toEqual([]);
    const confirmation = { id: decision.validationId, expectedVersion: 1, passageId: 'cross1' };
    await expect(call(gate, 'confirmCampusPassage', confirmation)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(call(reader, 'confirmCampusPassage', { ...confirmation, passageId: 'forged' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const results = await Promise.all([call(reader, 'confirmCampusPassage', confirmation), call(reader, 'confirmCampusPassage', confirmation)]);
    expect(results[0]).toEqual(results[1]);
    await expect(call(reader, 'confirmCampusPassage', { ...confirmation, passageId: 'second' })).rejects.toMatchObject({ code: 'CONFLICT' });
    const gateStatus = await call(gate, 'listGateExceptions', { id: 'gate' });
    expect(gateStatus.entryCount).toBe(1);
    expect(gateStatus.exceptions).toEqual([{ scanId: 'scan2', reason: 'DENIED', at: time(start) }]);
    expect(service.outbox(scope).events).toEqual([]);
    for (const [i, [resource, principal]] of [['lane', 'reader3'], ['turn', 'reader4']].entries()) {
      const device = actor('access-reader', principal, resource);
      const { validationId } = await scan(device, credentials[i + 1].presentationRef);
      await call(device, 'confirmCampusPassage', { ...confirmation, id: validationId, passageId: 'cross-' + resource });
    }
    const first = await call(employee, 'listMyCampusEntries', { limit: 1 });
    const second = await call(employee, 'listMyCampusEntries', { cursor: first.nextCursor });
    expect(second.entries.map(e => e.purpose)).toEqual(['PARKING', 'TURNSTILE']);
    await expect(call(guest, 'listMyCampusEntries', { cursor: first.nextCursor })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect((await call(guest, 'listMyCampusEntries', {})).entries).toHaveLength(0);
    const check = actor('access-reader', 'reader5', 'check');
    const lookup = await scan(check, credentials[3].presentationRef);
    await expect(call(check, 'confirmCampusPassage', { ...confirmation, id: lookup.validationId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('keeps gate and reception references bound to a live guest member or preapproved vehicle', async () => {
    const { service, issue, scan, revoked, call } = fixture();
    const resolve = (a: Authority, validationId: string) => service.resolveVisitorValidation({ ...scope, authority: a, validationId });
    const gateScan = await scan(gate, (await issue(guest)).presentationRef);
    expect(resolve(gate, gateScan.validationId)).toMatchObject({ purpose: 'GATE', version: 2, memberId: 'member' });
    expect(() => resolve(desk, gateScan.validationId)).toThrow('FORBIDDEN');
    const deskScan = await scan(desk, (await issue(guest)).presentationRef);
    expect(resolve(desk, deskScan.validationId)).toMatchObject({ purpose: 'RECEPTION', kind: 'VISITOR' });
    const vehicle = await scan(gate, 'courier');
    expect(resolve(gate, vehicle.validationId)).toMatchObject({ entitlementId: 'permit', version: 3, kind: 'COURIER' });
    revoked.add('ent-guest1');
    expect(() => resolve(desk, deskScan.validationId)).toThrow('FORBIDDEN');
    await expect(issue(guest)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(call(reader, 'confirmCampusPassage', { id: gateScan.validationId, expectedVersion: 1, passageId: 'p' }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(service.outbox(scope).events).toEqual([]);
  });

  it('isolates separate visitor member grants for the same guest identity', async () => {
    const { call, issue, scan } = fixture({
      entitlement: a => ({
        ...scope, kind: 'VISITOR', holder: guest.principal, memberId: a.resource === 'memberA' ? 'memberA' : 'memberB',
        entitlementId: 'invitation-' + a.resource, version: 1, expiresAt: time(start + 60_000),
      }),
    });
    const first = { ...guest, resource: 'memberA' };
    const second = { ...guest, resource: 'memberB', grantId: 'another' };
    const pass = await issue(first);
    const scan1 = await scan(gate, pass.presentationRef);
    await call(reader, 'confirmCampusPassage', { id: scan1.validationId, expectedVersion: 1, passageId: 'arrival1' });
    const { incidentId: id } = await call(first, 'createIncident', { signalId: 'help' });
    expect((await call(first, 'listMyCampusEntries', {})).entries).toHaveLength(1);
    expect((await call(second, 'listMyCampusEntries', {})).entries).toHaveLength(0);
    expect((await call(second, 'listIncidentAlerts', {})).alerts).toHaveLength(0);
    await expect(call(second, 'getIncident', { id })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(issue({ ...guest, resource: 'memberC' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('binds the employee holder and employment independently, even if a substituted grant passed upstream', async () => {
    const second = { ...employee, grantId: 'employee-other', resource: 'second-job' };
    const { call, issue, scan } = fixture({
      entitlement: a => ({
        ...scope, kind: 'EMPLOYEE', holder: employee.principal, entitlementId: 'entitlement-' + a.grantId,
        employmentId: a.grantId === second.grantId ? second.resource : employee.resource,
        version: 1, expiresAt: time(start + 60_000),
      }),
    });
    const pass = await issue(employee);
    const { validationId } = await scan(gate, pass.presentationRef);
    await call(reader, 'confirmCampusPassage', { id: validationId, expectedVersion: 1, passageId: 'one-entry' });
    const incident = await call(employee, 'createIncident', { signalId: 'signal' });
    expect((await issue(second)).passId).toBe(pass.passId);
    expect((await call(second, 'listMyCampusEntries', {})).entries).toEqual([]);
    expect((await call(second, 'listIncidentAlerts', {})).alerts).toEqual([]);
    await expect(call(second, 'getIncident', { id: incident.incidentId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    for (const invalid of [{ ...employee, principal: 'other' }, { ...employee, resource: employee.principal },
      { ...employee, resource: second.resource }, { ...employee, ...otherCampus }, { ...employee, ...otherTenant }]) {
      await expect(issue(invalid)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(call(invalid, 'listMyCampusEntries', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(call(invalid, 'createIncident', { signalId: 'bad' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    expect((await call(employee, 'listMyCampusEntries', {})).entries).toHaveLength(1);
    expect((await call(employee, 'listIncidentAlerts', {})).alerts).toEqual([incident]);
  });

  it('does not mint proofs without a provider or repeat an ambiguous provision with a changed operation key', async () => {
    await expect(fixture({ provision: undefined }).issue()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    let issued = 0;
    const { issue } = fixture({ provision: () => { issued++; throw new Error('reply lost'); } });
    for (let i = 0; i < 2; i++) await expect(issue(employee, 'attempt')).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' });
    expect(issued).toBe(1);
    await expect(fixture({ active: () => { throw new Error('offline'); } }).issue()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });

  it('cleans up scoped identity events once, preserving unrelated employment and rejecting foreign sources', async () => {
    const { issue, service, scan } = fixture({
      entitlement: a => ({
        ...scope, kind: 'EMPLOYEE', holder: a.principal, employmentId: 'job-' + a.grantId,
        entitlementId: 'grant-' + a.grantId, version: 1, expiresAt: time(start + 60_000),
      }),
    });
    const left = await issue(employee);
    const right = await issue({ ...employee, grantId: 'second', resource: 'job-second' });
    const liveGrant = await issue({ ...employee, grantId: 'third', resource: 'job-third' });
    const validation = await scan(gate, left.presentationRef, 'original');
    const revoke = {
      specversion: '1.0', id: 'event1', source: '/services/identity-and-tenancy', type: 'identity.grant.revoked',
      subject: employee.grantId, time: time(start), datacontenttype: 'application/json', tenantid: 'a', campusid: 'one',
      entityversion: 2, correlationid: 'test', causationid: 'command', schemaversion: '1.0.0',
      data: { grantId: employee.grantId, principalId: employee.principal },
    };
    expect(() => service.consumeIdentity(otherCampus, revoke)).toThrow('FORBIDDEN');
    expect(() => service.consumeIdentity(scope, { ...revoke, source: '/untrusted' })).toThrow('FORBIDDEN');
    expect(service.consumeIdentity(scope, { ...revoke, id: 'older', entityversion: 1 })).toBe(0);
    expect((await scan(gate, left.presentationRef, 'original')).validationId).toEqual(validation.validationId);
    expect(service.consumeIdentity(scope, revoke)).toBe(1);
    expect(service.consumeIdentity(scope, revoke)).toBe(0);
    expect(() => service.consumeIdentity(scope, { ...revoke, entityversion: 3 })).toThrow('CONFLICT');
    await expect(scan(gate, left.presentationRef, 'original')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const departure = {
      ...revoke, id: 'event2', type: 'identity.employee.offboarded', subject: 'job-second',
      data: { employmentId: 'job-second', principalId: employee.principal },
    };
    expect(service.consumeIdentity(scope, departure)).toBe(1);
    await expect(scan(gate, right.presentationRef)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await scan(gate, liveGrant.presentationRef)).kind).toBe('EMPLOYEE');
  });

  it('blocks stale positive replays, rechecks the scanning duty, and isolates missing, expired and unauthorised evidence', async () => {
    const { call, issue, scan, revoked, inactive, advance } = fixture();
    const first = await issue(employee, 'same');
    await expect(issue(employee, 'same')).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' });
    await expect(issue(employee, 'same', 'NFC')).rejects.toMatchObject({ code: 'CONFLICT' });
    const op = randomUUID();
    const command = () => scan(gate, first.presentationRef, 'scan', op);
    const { validationId } = await command();
    inactive.add(gate.grantId);
    await expect(command()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(call(reader, 'confirmCampusPassage', { id: validationId, expectedVersion: 1, passageId: 'p' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    inactive.clear();
    revoked.add('ent-employee1');
    await expect(command()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    revoked.clear();
    const credential = await issue();
    for (const binding of [otherTenant, otherCampus]) {
      await expect(scan({ ...gate, ...binding }, credential.presentationRef)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    await expect(scan({ ...gate, resource: 'desk' }, credential.presentationRef)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(scan(gate, credential.presentationRef, 'unverified')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    advance(61_000);
    await expect(command()).rejects.toMatchObject({ code: 'EXPIRED' });
    await expect(scan(gate, credential.presentationRef)).rejects.toMatchObject({ code: 'EXPIRED' });
    expect((await call(gate, 'listGateExceptions', { id: 'gate' })).exceptions.map(e => e.reason)).toEqual(['DENIED', 'EXPIRED']);
  });
});

describe('PRD-30 · W-14 to W-16 · help, handover and patrols', () => {
  it('keeps a staffed escalation pending through a roster outage', async () => {
    const { call, service, advance } = fixture({ onDuty: () => { throw new Error('roster offline'); } });
    const incident = await call(employee, 'createIncident', { signalId: 'interrupted' });
    expect(incident).toMatchObject({ state: 'OPEN', escalationLevel: 1 });
    expect(service.outbox(scope).dispatches.map(d => d.target)).toEqual(['SUPERVISOR', 'STAFFED_ESCALATION']);
    advance(16_000);
    expect(service.processEscalations(scope)).toBe(1);
    expect((await call(employee, 'getIncident', { id: incident.incidentId })).escalationLevel).toBe(2);
  });

  it('reports a cross-midnight response on the closure day and preserves the earlier open snapshot', async () => {
    const { call, advance } = fixture();
    const { incidentId: id } = await call(employee, 'createIncident', { signalId: 'spans-days' });
    await call(guard, 'acceptIncident', { id, expectedVersion: 1 });
    advance(86_400_000);
    await call(guard, 'recordIncidentResponse', { id, expectedVersion: 2, response: { action: 'CLOSE', outcome: 'REFERRED' } });
    expect(await call(supervisor, 'getSecurityOverview', { day: '2026-12-16' })).toMatchObject({ openIncidents: 1, closedIncidents: 0 });
    expect(await call(supervisor, 'getSecurityOverview', {})).toMatchObject({ openIncidents: 0, closedIncidents: 1 });
    advance(86_400_000);
    expect((await call(supervisor, 'getSecurityOverview', {})).closedIncidents).toBe(0);
  });

  it('opens once without location, dispatches independently of polling and escalates without push or an active guard', async () => {
    const { call, service, advance, offDuty } = fixture();
    const open = await call(employee, 'createIncident', { signalId: 'signal1' });
    expect(open).toMatchObject({ state: 'OPEN', escalationLevel: 0, version: 1 });
    expect(await call(employee, 'createIncident', { signalId: 'signal1' })).toEqual(open);
    expect(service.outbox(scope).events).toHaveLength(1);
    expect(service.outbox(scope).events[0].source).toBe('/services/access-and-safety');
    expect(service.outbox(scope).events[0].data).toEqual({ incidentId: open.incidentId });
    expect(service.outbox(scope).dispatches.map(d => d.target)).toEqual(['SUPERVISOR', 'GUARD', 'GUARD']);
    expect((await call(guard, 'listIncidentAlerts', {})).alerts).toEqual([open]);
    expect((await call(employee, 'listIncidentAlerts', {})).alerts).toEqual([open]);
    expect((await call(guest, 'listIncidentAlerts', {})).alerts).toEqual([]);
    expect((await call({ ...employee, ...otherCampus }, 'listIncidentAlerts', {})).alerts).toEqual([]);
    expect((await call({ ...supervisor, ...otherTenant }, 'listIncidentAlerts', {})).alerts).toEqual([]);
    const id = open.incidentId;
    expect((await call(supervisor, 'getSecurityOverview', {})).openIncidents).toBe(1);
    await expect(call(guard, 'getIncident', { id })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(call(guest, 'updateIncidentLocation', { id, expectedVersion: 1,
      location: { source: 'MANUAL', observedAt: time(start), landmark: 'Test lobby' } })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    advance(16_000);
    expect(service.processEscalations(scope)).toBe(1);
    expect(service.processEscalations(scope)).toBe(0);
    expect((await call(supervisor, 'getIncident', { id })).escalationLevel).toBe(1);
    offDuty.add('d1');
    offDuty.add('d2');
    const incident = await call(guest, 'createIncident', {
      signalId: 'signal1', location: { source: 'INDOOR', observedAt: time(start - 300_000), zoneId: 'zone1', floor: 'B1' },
    });
    expect(incident.escalationLevel).toBe(1);
    expect((await call(guest, 'getIncident', { id: incident.incidentId })).location).toBeUndefined();
    await expect(call(guard, 'acceptIncident', { id: incident.incidentId, expectedVersion: 2 })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(service.outbox(scope).dispatches.at(-1)?.target).toBe('STAFFED_ESCALATION');
  });

  it('serialises acknowledgement and explicitly transfers response and protected location without resetting first-response time', async () => {
    const { call, service, advance } = fixture();
    const { incidentId: id } = await call(guest, 'createIncident', { signalId: 'guest' });
    const location = { source: 'MANUAL', landmark: 'Test lift', floor: 'B2', observedAt: time(start) } as const;
    await call(guest, 'updateIncidentLocation', { id, expectedVersion: 1, location });
    advance(2_000);
    const op = randomUUID();
    const accept = () => call(guard, 'acceptIncident', { id, expectedVersion: 2 }, op);
    const results = await Promise.allSettled([accept(), call(next, 'acceptIncident', { id, expectedVersion: 2 })]);
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'rejected']);
    expect(results[1]).toMatchObject({ reason: { code: 'VERSION_CONFLICT' } });
    expect(await accept()).toMatchObject({ state: 'ACKNOWLEDGED', location, version: 3 });
    await expect(call(next, 'getIncident', { id })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(call(supervisor, 'recordIncidentResponse', { id, expectedVersion: 3,
      response: { action: 'CLOSE', outcome: 'RESOLVED' } })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await call(guard, 'recordIncidentResponse', { id, expectedVersion: 3, response: { action: 'OFFER', targetDutyId: 'd2' } });
    expect((await call(guard, 'getIncident', { id })).location).toEqual(location);
    await expect(call(next, 'getIncident', { id })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    advance(1_000);
    await call(next, 'acceptIncident', { id, expectedVersion: 4 });
    await expect(accept()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(call(guard, 'getIncident', { id })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await call(next, 'recordIncidentResponse', { id, expectedVersion: 5, response: { action: 'ARRIVE' } });
    await call(supervisor, 'recordIncidentResponse', { id, expectedVersion: 6, response: { action: 'ESCALATE' } });
    await call(next, 'recordIncidentResponse', { id, expectedVersion: 7, response: { action: 'CLOSE', outcome: 'RESOLVED' } });
    const detail = await call(guest, 'getIncident', { id });
    expect(detail.history.map(h => h.event)).toEqual(['OPENED', 'LOCATED', 'ACCEPTED', 'OFFERED', 'ACCEPTED', 'ARRIVED', 'ESCALATED', 'CLOSED']);
    expect(detail.history.every(h => !h.dutyId)).toBe(true);
    expect((await call(guard, 'listIncidentAlerts', {})).alerts).toEqual([]);
    const dashboard = await call(supervisor, 'getSecurityOverview', {});
    expect(dashboard.closedIncidents).toBe(1);
    expect(dashboard.rows.find(r => r.kind === 'INCIDENT')).toMatchObject({ acknowledgedAt: time(start + 2_000), arrivedAt: time(start + 3_000) });
    expect(JSON.stringify(service.outbox(scope))).not.toContain('Test lift');
    advance(200_000);
    expect(service.processEscalations(scope)).toBe(0);
    expect((await call(supervisor, 'getIncident', { id })).location).toBeUndefined();
    await expect(call(next, 'acceptIncident', { id, expectedVersion: 8 })).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('rejects stale fixes and unexpected actors and tracks a missed handover', async () => {
    const { call, offDuty, service } = fixture();
    const { incidentId: id } = await call(employee, 'createIncident', { signalId: 's' });
    await expect(call(employee, 'updateIncidentLocation', { id, expectedVersion: 1, location: {
      source: 'DEVICE', observedAt: time(start + 30_000), latitude: 0, longitude: 0, accuracyMetres: 1,
    } })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await call(supervisor, 'recordIncidentResponse', { id, expectedVersion: 1, response: { action: 'OFFER', targetDutyId: 'd1' } });
    await expect(call(next, 'acceptIncident', { id, expectedVersion: 2 })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    offDuty.add('d1');
    expect(service.processEscalations(scope)).toBe(1);
    expect(await call(next, 'acceptIncident', { id, expectedVersion: 3 })).toMatchObject({ state: 'ACKNOWLEDGED' });
    offDuty.add('d2');
    expect(service.processEscalations(scope)).toBe(1);
    expect(service.processEscalations(scope)).toBe(0);
    await expect(call({ ...supervisor, resource: 'other' }, 'getSecurityOverview', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(call({ ...employee, ...otherCampus }, 'getIncident', { id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('records server-timed proof once per checkpoint, counts late rounds and rejects off-duty and cross-resource reads', async () => {
    const { call, advance, offDuty } = fixture();
    expect((await call(guard, 'getPatrolRound', { id: 'round' })).remainingCheckpointIds).toEqual(['first', 'second']);
    await expect(call(next, 'getPatrolRound', { id: 'round' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const data = { roundId: 'round', checkpointId: 'first', proofId: 'proof', expectedVersion: 1 };
    await expect(call(guard, 'recordPatrolCheckpoint', { ...data, proofId: 'fake' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const race = await Promise.allSettled([call(guard, 'recordPatrolCheckpoint', data), call(guard, 'recordPatrolCheckpoint', data)]);
    expect(race.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    const finish = { ...data, expectedVersion: 2, checkpointId: 'second' };
    await expect(call(guard, 'recordPatrolCheckpoint', finish)).rejects.toMatchObject({ code: 'CONFLICT' });
    advance(32_000);
    const done = await call(guard, 'recordPatrolCheckpoint', { ...finish, proofId: 'proof2' });
    expect(done.completedAt).toBe(time(start + 32_000));
    expect(await call(supervisor, 'getSecurityOverview', {})).toMatchObject({ roundsDue: 1, roundsOnTime: 0 });
    offDuty.add('d1');
    await expect(call(guard, 'getPatrolRound', { id: 'round' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await call(supervisor, 'getPatrolRound', { id: 'round' })).version).toBe(3);
  });
});

describe('PRD-31 and operation recovery', () => {
  it('delivers a controlled drill only to deduplicated campus recipients and distinguishes failure from pending', async () => {
    const { service, call, advance } = fixture();
    await expect(call(guard, 'createEmergencyBroadcast', drill)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(call(admin, 'createEmergencyBroadcast', { ...drill, kind: 'EMERGENCY' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const alert = await call(admin, 'createEmergencyBroadcast', drill);
    expect(await call(admin, 'createEmergencyBroadcast', drill)).toEqual(alert);
    const id = alert.broadcastId;
    expect((await call(guest, 'listCampusAlerts', { broadcastId: id })).alerts[0].message).toBe('Synthetic drill only');
    expect((await call({ ...employee, ...otherCampus }, 'listCampusAlerts', {})).alerts).toEqual([]);
    await expect(call({ ...admin, ...otherTenant }, 'getEmergencyBroadcast', { id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const targets = service.outbox(scope).broadcastIntents;
    const legacy = service.outbox(otherTenant).broadcastIntents;
    expect([targets.length, legacy.length, service.outbox(otherCampus).broadcastIntents.length]).toEqual([2, 1, 0]);
    expect(() => service.recordBroadcastDelivery({ ...scope, ...legacy[0], receipt: 'DELIVERED' })).toThrow('FORBIDDEN');
    for (const target of targets) service.recordBroadcastDelivery({ ...scope, ...target, receipt: 'DELIVERED' });
    const pending = await call(admin, 'getEmergencyBroadcast', { id });
    expect(pending.state).toBe('RECONCILING');
    expect(pending.cohorts.find(c => c.cohort === 'LEGACY')).toMatchObject({ pending: 1, delivered: 0 });
    service.recordBroadcastDelivery({ ...otherTenant, ...legacy[0], receipt: 'FAILED' });
    service.recordBroadcastDelivery({ ...otherTenant, ...legacy[0], receipt: 'FAILED' });
    expect(await call(admin, 'getEmergencyBroadcast', { id })).toMatchObject({ version: 4, state: 'PARTIAL_FAILURE' });
    advance(61_000);
    expect((await call(employee, 'listCampusAlerts', {})).alerts).toEqual([]);
  });

  it('confirms an active drill only for the named recipient without changing delivery', async () => {
    const { service, call, advance } = fixture();
    const alert = await call(admin, 'createEmergencyBroadcast', drill);
    const input = { id: alert.broadcastId, expectedVersion: alert.version };
    const before = service.outbox(scope).broadcastIntents;
    await expect(call(guard, 'acknowledgeCampusAlert', input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(call({ ...employee, ...otherCampus }, 'acknowledgeCampusAlert', input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(call(employee, 'acknowledgeCampusAlert', { ...input, expectedVersion: alert.version + 1 }))
      .rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    const receipt = await call(employee, 'acknowledgeCampusAlert', input);
    advance(1_000);
    expect(await call(employee, 'acknowledgeCampusAlert', input)).toEqual(receipt);
    expect((await call(employee, 'listCampusAlerts', {})).alerts[0].acknowledgedAt).toBe(time(start));
    expect((await call(guest, 'listCampusAlerts', {})).alerts[0]).not.toHaveProperty('acknowledgedAt');
    expect(service.outbox(scope).broadcastIntents).toEqual(before);
    advance(59_000);
    await expect(call(employee, 'acknowledgeCampusAlert', input)).rejects.toMatchObject({ code: 'EXPIRED' });
  });

  it('rejects a foreign-campus target before queuing anything', async () => {
    const { service, call } = fixture({ campaign: () => ({
      ...drill, expiresAt: time(start + 60_000), message: 'Test only',
      recipients: [{ ...scope, principal: 'ok', cohort: 'PILOT' }, { ...otherCampus, principal: 'wrong', cohort: 'LEGACY' }],
    }) });
    await expect(call(admin, 'createEmergencyBroadcast', drill)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(service.outbox(scope).broadcastIntents).toEqual([]);
  });

  it('recovers a lost acknowledgement after explicit transfer, preserving a safe reference and never replaying credentials', async () => {
    const { call, inactive, issue, scan } = fixture({
      successor: (a, original) => a.principal === 'g2' && original.principal === 'g1',
    });
    const id = randomUUID();
    await expect(call(gate, 'getAccessOperationStatus', { id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const decision = await scan(gate, (await issue()).presentationRef, 'scan1', id);
    const result = await call(gate, 'getAccessOperationStatus', { id });
    expect(result).toEqual({ operationId: id, status: 'COMMITTED', version: 1, resultId: decision.validationId });
    inactive.add(gate.grantId);
    await expect(call(gate, 'getAccessOperationStatus', { id })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(call(next, 'getAccessOperationStatus', { id })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await call({ ...next, resource: 'gate' }, 'getAccessOperationStatus', { id })).toEqual(result);
    await expect(call({ ...gate, ...otherTenant, grantId: 'other' }, 'getAccessOperationStatus', { id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('does not repeat an uncertain passage when the reader adapter times out', async () => {
    let attempts = 0;
    const { call, issue, scan } = fixture({ passage: () => { attempts++; throw new Error('transport failed'); } });
    const validation = await scan(gate, (await issue()).presentationRef);
    const op = randomUUID();
    const command = () => call(reader, 'confirmCampusPassage', { id: validation.validationId, expectedVersion: 1, passageId: 'cross' }, op);
    await expect(command()).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' });
    await expect(command()).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' });
    expect(attempts).toBe(1);
    expect((await call(reader, 'getAccessOperationStatus', { id: op })).status).toBe('REVIEW');
  });
});
