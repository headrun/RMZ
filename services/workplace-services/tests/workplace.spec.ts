import { randomUUID } from 'node:crypto';
import { domain } from '@rmz/contracts/workplace-services';
import { describe, expect, it } from 'vitest';
import {
  employee, tenant, visitor, lobby, tech, guard, reception, site, passenger, publisher, ratings,
  worker, opening, makePlace, locations, edges, graph, fixture, request, report, route, ticket, startRun, schedule, visit,
} from './fixtures.ts';

describe('PRD-19 · W-06 and delivery destinations', () => {
  it('uses only accessible directed paths in the approved snapshot and permits manual origins', async () => {
    const { run } = fixture();
    expect((await run(visitor, 'getIndoorRoute', route)).steps.map(s => s.location.id)).toEqual(['entrance', 'lift', 'room']);
    expect((await run(employee, 'getIndoorRoute', { ...route, stepFree: false })).steps).toHaveLength(2);
    expect((await run(employee, 'listWayfindingLocations', { buildingId: 'tower-b', floorId: '2' })).locations)
      .toEqual([locations[2]]);
    await expect(run(employee, 'getIndoorRoute', { ...route, toLocationId: 'hidden' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(run(employee, 'getIndoorRoute', { ...route, mapVersion: 2 })).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    await expect(run(employee, 'getIndoorRoute', { ...route, fromLocationId: 'room' })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(run(employee, 'getIndoorRoute', { ...route, fromLocationId: 'room', toLocationId: 'entrance' }))
      .rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect(run(lobby, 'getIndoorRoute', route)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('fails closed on a missing floor, closed lift, wrong audience and missing provider', async () => {
    const base = graph(employee);
    for (const map of [
      undefined, { ...base, locations: locations.filter(p => p.id !== 'lift') },
      { ...base, edges: edges.map(e => ({ ...e, open: e.fromLocationId !== 'lift' })) },
    ]) {
      await expect(fixture({ approvedMap: () => map }).run(employee, 'getIndoorRoute', route))
        .rejects.toMatchObject({ code: 'UNAVAILABLE' });
    }
    await expect(fixture({ approvedMap: () => ({ ...base, resource: 'foreign' }) }).run(employee, 'getIndoorRoute', route))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('binds pages to filters and actor and discloses only active personal destination labels', async () => {
    const many = Array.from({ length: 26 }, (_, i) => makePlace('floor-' + i, 'FLOOR'));
    const desk = { tenant: employee.tenant, campus: employee.campus, resource: employee.resource,
      employeeId: employee.principal, active: true, destinationId: 'desk-1', label: 'Tower A, Desk 1' };
    const { run } = fixture({
      approvedMap: actor => ({ ...graph(actor), locations: many }),
      deliveryDestinations: () => [desk, { ...desk, employeeId: 'other' }, { ...desk, active: false }, { ...desk, campus: 'other' }],
    });
    const first = await run(employee, 'listWayfindingLocations', {});
    expect(first.locations).toHaveLength(25);
    const cursor = first.nextCursor;
    expect((await run(employee, 'listWayfindingLocations', { cursor })).locations).toEqual(many.slice(25));
    await expect(run(visitor, 'listWayfindingLocations', { cursor })).rejects.toMatchObject({ code: 'EXPIRED' });
    await expect(run(employee, 'listWayfindingLocations', { cursor, floorId: 'g' })).rejects.toMatchObject({ code: 'EXPIRED' });
    expect(await run(employee, 'listDeliveryDestinations', {})).toEqual({
      destinations: [{ destinationId: desk.destinationId, label: desk.label }], nextCursor: null,
    });
    await expect(run(visitor, 'listDeliveryDestinations', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

describe('PRD-22 · W-12 / W-20', () => {
  it('races assignment, records progress, checks proof, emits one redacted closure and reconciles a lost reply', async () => {
    const { run, service, advance } = fixture();
    const key = randomUUID();
    const opened = await run(tenant, 'createServiceRequest', request, key);
    const { id } = opened;
    expect(await run(tenant, 'createServiceRequest', request, key)).toEqual(opened);
    await expect(run(tenant, 'createServiceRequest', { ...request, title: 'Other' }, key))
      .rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(run(tenant, 'createServiceRequest', request)).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(run(employee, 'getServiceRequest', { id })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const assignment = { id, expectedVersion: 1, assigneeId: 'tech', priority: 'URGENT' };
    await expect(run(lobby, 'assignServiceRequest', { ...assignment, assigneeId: 'intruder' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const attempts = await Promise.allSettled([run(lobby, 'assignServiceRequest', assignment), run(lobby, 'assignServiceRequest', assignment)]);
    expect(attempts.filter(a => a.status === 'fulfilled')).toHaveLength(1);
    expect(attempts.find(a => a.status === 'rejected')).toMatchObject({ reason: { code: 'VERSION_CONFLICT' } });
    const second = await run(employee, 'createServiceRequest', { ...request, requestRef: 'second' });
    await run(lobby, 'assignServiceRequest', { ...assignment, id: second.id, priority: 'LOW' });
    advance(6);
    expect((await run(tech, 'listServiceRequests', { openOnly: true })).requests)
      .toMatchObject([{ id, overdue: true }, { id: second.id, overdue: false }]);
    const close = { id, expectedVersion: 3, resolution: 'Seal replaced', proofRef: 'proof-REPAIR' };
    await expect(run(tech, 'closeRepair', { ...close, expectedVersion: 2 })).rejects.toMatchObject({ code: 'CONFLICT' });
    await run(tech, 'updateRepairProgress', { id, expectedVersion: 2, progress: 'Inspecting' });
    await expect(run(tech, 'closeRepair', { ...close, proofRef: 'foreign' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const operationId = randomUUID();
    const results = await Promise.all([run(tech, 'closeRepair', close, operationId), run(tech, 'closeRepair', close, operationId)]);
    expect(results[0]).toEqual(results[1]);
    expect(await run(tenant, 'getServiceRequest', { id })).toMatchObject({ state: 'CLOSED', overdue: false, resolution: close.resolution });
    expect(await run({ ...tech, shiftId: 'next' }, 'getWorkplaceOperation', { id: operationId }))
      .toEqual({ result: { state: 'COMMITTED', recordId: id, version: 4 } });
    expect(await run(employee, 'getWorkplaceOperation', { id: operationId })).toEqual({ result: { state: 'MISSING' } });
    expect(await service.outbox(publisher)).toHaveLength(1);
    const [event] = await service.outbox(publisher);
    expect(event).toMatchObject({ type: 'repair.closed', source: '/services/workplace-services', subject: id, entityversion: 4 });
    expect(event.data).toEqual({ requestId: id, requesterId: tenant.principal });
    expect(await service.outbox({ ...publisher, campus: 'other' })).toEqual([]);
    await expect(service.outbox(tech)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await service.repairRating(id, ratings)).toMatchObject({
      evidenceId: id, requester: tenant.principal, recipient: tech.principal, lobbyTower: tech.resource,
    });
    expect(await service.repairRating(id, { ...ratings, resource: 'other' })).toBeNull();
    expect((await service.readAudit(worker)).filter(r => r.operation === 'closeRepair')).toHaveLength(1);
  });

  it('rejects a stale assignee even on replay and closes the prior shift', async () => {
    const { run } = fixture();
    const { id } = await run(employee, 'createServiceRequest', request);
    await run(lobby, 'assignServiceRequest', { id, expectedVersion: 1, assigneeId: 'tech', priority: 'HIGH' });
    const key = randomUUID();
    const update = { id, expectedVersion: 2, progress: 'Started' };
    await run(tech, 'updateRepairProgress', update, key);
    await run(lobby, 'assignServiceRequest', { id, expectedVersion: 3, assigneeId: 'tech2', priority: 'HIGH' });
    await expect(run(tech, 'updateRepairProgress', update, key)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(run({ ...lobby, shiftId: undefined }, 'getServiceRequest', { id })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await run(tech, 'listServiceRequests', { openOnly: false })).requests).toEqual([]);
  });

  it('isolates tenants, campuses, towers, instances and permissions and rejects caller-supplied identity', async () => {
    const { run, service } = fixture();
    const { id } = await run(employee, 'createServiceRequest', request);
    for (const grant of [{ ...lobby, tenant: 'other' }, { ...lobby, campus: 'other' }, { ...lobby, resource: 'other' }]) {
      expect((await run(grant, 'listServiceRequests', { openOnly: false })).requests).toEqual([]);
      await expect(run(grant, 'getServiceRequest', { id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
    await expect(fixture().run(lobby, 'getServiceRequest', { id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(run({ ...employee, permissions: [] }, 'getServiceRequest', { id })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(run(employee, 'createServiceRequest', { ...request, locationId: 'room' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(run(employee, 'createServiceRequest', { ...request, requesterId: 'fake' })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(service.dispatch({ authority: employee, domain: domain.name, operation: 'getServiceRequest',
      tenant: 'wrong', campus: employee.campus, input: { id }, correlationId: 'trace' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

describe('PRD-23 · claims and physical custody', () => {
  it('limits detail, denies the losing claimant, requires explicit custody transfer and one return', async () => {
    const { run } = fixture();
    const { id } = await run(employee, 'reportWorkplaceItem', report);
    expect((await run(employee, 'listWorkplaceItems', {})).items).toMatchObject([{ id, state: 'REPORTED' }]);
    expect(await run(visitor, 'listWorkplaceItems', {})).toEqual({ items: [], nextCursor: null });
    expect(await run(guard, 'getWorkplaceItem', { id })).toMatchObject({ description: report.description });
    const claim = { itemId: id, ownership: 'A unique stripe', evidenceRef: 'proof-OWNERSHIP' };
    await expect(run(visitor, 'createItemClaim', claim)).rejects.toMatchObject({ code: 'CONFLICT' });
    await run(guard, 'acceptItemCustody', { id, expectedVersion: 1 });
    const first = await run(visitor, 'createItemClaim', claim);
    const second = await run(employee, 'createItemClaim', { ...claim, ownership: 'Another distinctive mark' });
    expect((await run(guard, 'listItemClaims', {})).claims).toHaveLength(2);
    expect((await run(visitor, 'listItemClaims', {})).claims).toEqual([first]);
    await expect(run(employee, 'getItemClaim', { id: first.id })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const approve = { expectedVersion: 1, decision: 'VERIFY', decisionRef: 'proof-VERIFY' };
    const decisions = await Promise.allSettled([first, second].map(c => run(guard, 'reviewItemClaim', { id: c.id, ...approve })));
    expect(decisions.map(d => d.status)).toEqual(['fulfilled', 'rejected']);
    await run(reception, 'reviewItemClaim', { id: second.id, expectedVersion: 1, decision: 'DENY', decisionRef: 'proof-DENY' });
    const release = { id: first.id, expectedVersion: 2, expectedItemVersion: 4, receiptRef: 'proof-RETURN' };
    const transferId = randomUUID();
    await run(guard, 'offerItemCustody', { id, expectedVersion: 2, recipientId: reception.principal }, transferId);
    await expect(run(guard, 'recordItemReturn', { ...release, expectedItemVersion: 3 })).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(run(guard, 'acceptItemCustody', { id, expectedVersion: 3 })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await run(reception, 'getWorkplaceOperation', { id: transferId }))
      .toEqual({ result: { state: 'COMMITTED', recordId: id, version: 3 } });
    await run(reception, 'acceptItemCustody', { id, expectedVersion: 3 });
    await expect(run(guard, 'recordItemReturn', release)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(run({ ...reception, shiftId: 'later' }, 'recordItemReturn', release)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const attempts = await Promise.allSettled([run(reception, 'recordItemReturn', release), run(reception, 'recordItemReturn', release)]);
    expect(attempts.filter(a => a.status === 'fulfilled')).toHaveLength(1);
    expect(await run(reception, 'getWorkplaceItem', { id })).toMatchObject({ state: 'RETURNED', version: 5 });
    expect(await run(visitor, 'getItemClaim', { id: first.id })).toMatchObject({ state: 'RETURNED', version: 3 });
  });

  it('restricts a checked-out guest to the named open claim until expiry and blocks old replay', async () => {
    let checkedOut = false;
    let claimId = 'pending';
    const { run, advance } = fixture({ visitorAccess: () => checkedOut ? {
      ...visit, kind: 'CLAIM', claimId, version: 1, expiresAt: new Date(opening + 60_000).toISOString(),
    } : visit });
    const { id } = await run(guard, 'reportWorkplaceItem', report);
    await run(guard, 'acceptItemCustody', { id, expectedVersion: 1 });
    const key = randomUUID();
    const claim = { itemId: id, ownership: 'Green trim' };
    claimId = (await run(visitor, 'createItemClaim', claim, key)).id;
    checkedOut = true;
    expect(await run(visitor, 'getItemClaim', { id: claimId })).toMatchObject({ id: claimId });
    await expect(run(visitor, 'getItemClaim', { id: 'unknown' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(run(visitor, 'createItemClaim', claim, key)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(run(visitor, 'getIndoorRoute', route)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    advance(2);
    await expect(run(visitor, 'getItemClaim', { id: claimId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('denies custody of a lost report, a missing visitor check and unmatched discovery', async () => {
    const { run } = fixture({ visitorAccess: undefined, matchedItem: () => false });
    const { id } = await run(employee, 'reportWorkplaceItem', { ...report, kind: 'LOST' });
    await expect(run(guard, 'acceptItemCustody', { id, expectedVersion: 1 })).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(run(visitor, 'reportWorkplaceItem', report)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect(run(employee, 'createItemClaim', { itemId: id, ownership: 'A mark' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

describe('PRD-24 and PRD-25', () => {
  it.each(['CHAT', 'TICKET'])('keeps private %s history contiguous when a reply races resolution', async channel => {
    const { run } = fixture();
    const { id } = await run(tenant, 'openHelpCase', { ...ticket, channel });
    expect((await run(lobby, 'listHelpCases', {})).cases).toHaveLength(1);
    expect((await run(employee, 'listHelpCases', {})).cases).toHaveLength(0);
    await expect(run(employee, 'getHelpHistory', { id })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const reply = { id, messageRef: 'a', body: 'Open at 8', expectedVersion: 1 };
    await run(lobby, 'replyToHelpCase', reply);
    await expect(run(lobby, 'replyToHelpCase', { ...reply, expectedVersion: 2 })).rejects.toMatchObject({ code: 'CONFLICT' });
    const resolution = { id, messageRef: 'c', expectedVersion: 3, resolution: 'Answered' };
    await expect(run(tenant, 'resolveHelpCase', resolution)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await run(tenant, 'replyToHelpCase', { ...reply, expectedVersion: 2, messageRef: 'b', body: 'Thanks' });
    const race = await Promise.allSettled([run(lobby, 'resolveHelpCase', resolution),
      run(tenant, 'replyToHelpCase', { ...reply, expectedVersion: 3, messageRef: 'd' })]);
    expect(race.map(r => r.status)).toEqual(['fulfilled', 'rejected']);
    const history = await run(tenant, 'getHelpHistory', { id });
    expect(history.helpCase).toMatchObject({ version: 4, state: 'RESOLVED' });
    expect(history.messages.map(m => [m.sequence, m.sender])).toEqual([
      [1, 'REQUESTER'], [2, 'LOBBY'], [3, 'REQUESTER'], [4, 'LOBBY'],
    ]);
    await expect(run(lobby, 'replyToHelpCase', { ...reply, expectedVersion: 4, messageRef: 'late' }))
      .rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('publishes complete timetables to the right campus and preserves the old version on failed edits', async () => {
    const { run } = fixture();
    const first = await run(site, 'publishShuttleTimetable', schedule);
    expect(first.version).toBe(1);
    await expect(run(site, 'publishShuttleTimetable', schedule)).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    for (const runs of [[startRun, startRun], [{ ...startRun, stops: [...startRun.stops].reverse() }]]) {
      await expect(run(site, 'publishShuttleTimetable', { ...schedule, expectedVersion: 1, runs }))
        .rejects.toMatchObject({ code: 'INVALID_INPUT' });
    }
    expect((await run(passenger, 'listShuttleTimetables', {})).timetables).toEqual([first]);
    const next = await run(site, 'publishShuttleTimetable', { ...schedule, lineName: 'Updated loop', expectedVersion: 1 });
    expect((await run(passenger, 'listShuttleTimetables', {})).timetables).toEqual([next]);
    expect((await run({ ...passenger, campus: 'other', resource: 'other' }, 'listShuttleTimetables', {})).timetables).toEqual([]);
    await expect(run(passenger, 'publishShuttleTimetable', schedule)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(run({ ...visitor, resource: 'campus-a' }, 'listShuttleTimetables', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

describe('current authority and Identity event cleanup', () => {
  const consumer = { ...worker, resource: employee.campus };
  const revocation = {
    specversion: '1.0', id: 'revoke-1', type: 'identity.grant.revoked', source: '/services/identity-and-tenancy',
    subject: employee.grantId, tenantid: employee.tenant, campusid: employee.campus, time: new Date(opening).toISOString(),
    entityversion: 2, correlationid: 'trace-1', causationid: 'caused-1', schemaversion: '1.0.0',
    datacontenttype: 'application/json', data: { grantId: employee.grantId, principalId: employee.principal },
  };

  it('distinguishes in-flight, committed and uncertain results without repeating a failed provider request', async () => {
    let attempts = 0;
    const { run } = fixture({ approvedMap: () => { attempts++; throw new Error('acknowledgement lost'); } });
    const key = randomUUID();
    const [opened, status] = await Promise.all([
      run(employee, 'openHelpCase', ticket, key),
      run(employee, 'getWorkplaceOperation', { id: key }),
    ]);
    expect(status.result.state).toBe('PENDING');
    expect(await run(employee, 'getWorkplaceOperation', { id: key }))
      .toEqual({ result: { state: 'COMMITTED', recordId: opened.id, version: 1 } });
    const unknown = randomUUID();
    await expect(run(employee, 'createServiceRequest', request, unknown)).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' });
    expect(await run(employee, 'getWorkplaceOperation', { id: unknown })).toEqual({ result: { state: 'REVIEW' } });
    expect(await run(tenant, 'getWorkplaceOperation', { id: unknown })).toEqual({ result: { state: 'MISSING' } });
    await expect(run(employee, 'createServiceRequest', request, unknown)).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' });
    expect(attempts).toBe(1);
  });

  it('checks the writer for replay before event delivery and handles duplicate and delayed revocations', async () => {
    let enabled = true;
    const { service, run } = fixture({ isCurrent: a => a.principal !== employee.principal || enabled });
    const key = randomUUID();
    await run(employee, 'openHelpCase', ticket, key);
    enabled = false;
    await expect(run(employee, 'openHelpCase', ticket, key)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    enabled = true;
    await service.consume(revocation, consumer);
    await service.consume(revocation, consumer);
    await expect(service.consume({ ...revocation, entityversion: 4 }, consumer)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(run(employee, 'openHelpCase', ticket, key)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await run({ ...employee, grantId: 'separate' }, 'listHelpCases', {})).cases).toHaveLength(1);
    expect((await run({ ...employee, tenant: 'other' }, 'listHelpCases', {})).cases).toHaveLength(0);
  });

  it('limits offboarding to verified employment grants and rejects foreign, invalid and unavailable sources', async () => {
    const { service, run } = fixture({ offboardedGrants: () => [employee.grantId] });
    const offboarded = { ...revocation, id: 'end-1', type: 'identity.employee.offboarded', subject: 'employment-1',
      data: { employmentId: 'employment-1', principalId: employee.principal } };
    await expect(service.consume({ ...revocation, source: '/services/other' }, consumer)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(service.consume(revocation, { ...consumer, campus: 'other' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(service.consume({ ...revocation, data: {} }, consumer)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(service.consume({ ...offboarded, type: 'unrelated' }, consumer)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(fixture().service.consume(offboarded, consumer)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await service.consume(offboarded, consumer);
    await expect(run(employee, 'openHelpCase', ticket)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await run({ ...employee, grantId: 'other-grant' }, 'openHelpCase', ticket)).toMatchObject({ state: 'OPEN' });
    await expect(fixture({ isCurrent: undefined }).run(employee, 'listHelpCases', {})).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect(fixture({ isCurrent: () => { throw new Error('timeout'); } }).run(employee, 'listHelpCases', {}))
      .rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });
});
