import { randomBytes, randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import type { Authority } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/workplace-services';
import type { DurableContext } from '@rmz/service-runtime';
import { createService } from '../src/index.ts';
import { award, release, resourceMap } from '../src/persistence.ts';
import { defaults, employee, guard, reception, site, graph, runner, report, route, ticket } from './fixtures.ts';

// Exercise the service boundary without starting PostgreSQL in the unit lane.
// durability.integration.ts separately uses the private PostgreSQL 16 harness.
function records() {
  const key = randomBytes(32);
  let state = new Map<string, unknown>();
  const query = vi.fn().mockResolvedValue({ rowCount: 1 });
  function collection<T>(name: string, empty: T): T {
    if (!state.has(name)) state.set(name, empty);
    return state.get(name) as T;
  }
  function context(actor: Authority): DurableContext {
    state = structuredClone(state);
    return {
      actor, service: domain.name,
      client: { query } as unknown as DurableContext['client'],
      map: <K, V>(name: string) => collection(name, new Map<K, V>()),
      set: <V>(name: string) => collection(name, new Set<V>()),
      list: <V>(name: string) => collection(name, [] as V[]),
      secret: () => key, publish: vi.fn(), beforeCommit: vi.fn(), afterCommit: vi.fn(),
      seal: () => { throw new Error('Unexpected seal'); },
      open: () => { throw new Error('Unexpected open'); },
    };
  }
  return { context, query };
}

it('hydrates approved locations, directed edges and personal destinations with independent revisions', async () => {
  const store = records();
  const admin = { ...site, resource: employee.resource, permissions: [
    'workplace-services.publishWorkplaceMap', 'workplace-services.publishDeliveryDesks',
  ] };
  const service = (actor: Authority) => createService(defaults({ approvedMap: undefined }), store.context(actor));
  const map = { ...graph(admin), version: 1 };
  const desk = { tenant: admin.tenant, campus: admin.campus, resource: admin.resource,
    employeeId: employee.principal, destinationId: 'desk-1', label: 'Desk 1', active: true };
  const importer = service(admin);
  await expect(importer.publishWorkplaceMap({ ...map, resource: 'foreign' }, admin)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(importer.publishWorkplaceMap({ ...map, locations: [...map.locations, map.locations[0]] }, admin))
    .rejects.toMatchObject({ code: 'INVALID_INPUT' });
  await expect(importer.publishWorkplaceMap({ ...map, edges: [{ ...map.edges[0], toLocationId: 'missing' }] }, admin))
    .rejects.toMatchObject({ code: 'INVALID_INPUT' });
  expect(await importer.publishWorkplaceMap(map, admin)).toBe(1);
  await expect(importer.publishWorkplaceMap(map, admin)).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  await expect(importer.publishDeliveryDesks([desk, desk], 0, admin)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  expect(await importer.publishDeliveryDesks([desk], 0, admin)).toBe(1);
  const fresh = runner(service(employee));
  expect((await fresh(employee, 'getIndoorRoute', { ...route, mapVersion: 1 })).steps).toHaveLength(3);
  expect((await fresh(employee, 'listDeliveryDestinations', {})).destinations[0].label).toBe('Desk 1');
  await expect(fresh({ ...employee, grantId: 'other' }, 'listDeliveryDestinations', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await service(admin).publishDeliveryDesks([], 1, admin);
  expect((await runner(service(employee))(employee, 'listDeliveryDestinations', {})).destinations).toEqual([]);
  const denied = runner(createService(defaults({ approvedMap: () => undefined }), store.context(employee)));
  await expect(denied(employee, 'listWayfindingLocations', {})).rejects.toMatchObject({ code: 'UNAVAILABLE' });
});

it('restores report drafts across shifts without copying unsaved fields or allowing a second submission', async () => {
  const store = records();
  const grant = (a: Authority) => ({ ...a, permissions: [...a.permissions, 'workplace-services.saveReportDraft', 'workplace-services.readReportDraft'] });
  const old = grant(guard);
  const incoming = grant(reception);
  const original = createService(defaults(), store.context(old));
  await expect(original.saveReportDraft({ ...report, secret: 'hidden' }, 0, old)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  const saved = await original.saveReportDraft(report, 0, old);
  expect(saved.version).toBe(1);
  const next = createService(defaults(), store.context(incoming));
  await expect(next.saveReportDraft(report, 0, incoming)).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  expect(await next.readReportDraft(report.reportRef, incoming)).toMatchObject({ form: report, savedBy: old.principal });
  const call = runner(next);
  await expect(call(incoming, 'reportWorkplaceItem', { ...report, category: 'different' })).rejects.toMatchObject({ code: 'CONFLICT' });
  await call(incoming, 'reportWorkplaceItem', report);
  const reopened = createService(defaults(), store.context(old));
  expect(await reopened.readReportDraft(report.reportRef, old)).toBeNull();
  await expect(runner(reopened)(old, 'reportWorkplaceItem', report)).rejects.toMatchObject({ code: 'CONFLICT' });
});

it('rejects a replay without a matching operation receipt and reassembles the conversation by case and sequence', async () => {
  const store = records();
  const key = randomUUID();
  const opened = await runner(createService(defaults(), store.context(employee)))(employee, 'openHelpCase', ticket, key);
  const next = createService(defaults(), store.context(employee));
  const ctx = { operation: 'openHelpCase', authority: employee, tenant: employee.tenant, campus: employee.campus,
    input: ticket, domain: domain.name, correlationId: 'trace', operationId: key };
  await expect(next.checkReplay(ctx)).resolves.toBeUndefined();
  await expect(next.checkReplay({ ...ctx, operationId: randomUUID() })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  expect((await runner(next)(employee, 'getHelpHistory', { id: opened.id })).messages[0].body).toBe(ticket.body);
});

it('isolates legacy reports, claims and saved drafts across roles held by the same person', async () => {
  const store = records();
  const principal = reception.principal;
  const customer = { ...employee, principal, permissions: [...employee.permissions,
    'workplace-services.readReportDraft', 'workplace-services.saveReportDraft'] };
  const staff = { ...reception, permissions: [...reception.permissions,
    'workplace-services.readReportDraft', 'workplace-services.saveReportDraft'] };
  await createService(defaults(), store.context(staff)).saveReportDraft(report, 0, staff);

  // Historical rows had only a principal. The operation receipt identifies
  // the filing role. A missing or contradictory receipt cannot prove ownership.
  const db = store.context(customer);
  const outcomes = resourceMap<unknown[]>(db, 'Outcomes');
  const reports = resourceMap(db, 'Reports');
  const claims = resourceMap(db, 'Claims');
  const at = '2026-12-15T04:00:00Z';
  for (const [suffix, roles] of Object.entries({
    staff: ['reception'], guest: ['visitor'], own: ['employee'], unknown: [], ambiguous: ['employee', 'reception'],
  })) {
    const itemId = 'item-' + suffix;
    const claimId = 'claim-' + suffix;
    reports.set(itemId, { reporter: principal, record: { id: itemId, kind: 'FOUND', version: 2,
      state: 'HELD', category: report.category, description: report.description, locationId: report.locationId } });
    claims.set(claimId, { claimant: principal, record: {
      id: claimId, itemId, state: 'SUBMITTED', version: 1, ownership: 'Private mark', updatedAt: at,
    } });
    for (const role of roles) {
      const receipt = { actor: principal, role, version: 1, correlationId: randomUUID(), at };
      outcomes.set(randomUUID(), [{ ...receipt, operation: 'reportWorkplaceItem', recordId: itemId }]);
      outcomes.set(randomUUID(), [{ ...receipt, operation: 'createItemClaim', recordId: claimId }]);
    }
  }
  const service = createService(defaults(), store.context(customer));
  const run = runner(service);
  const denied = { code: 'FORBIDDEN' };
  expect((await run(customer, 'listWorkplaceItems', {})).items.map(row => row.id)).toEqual(['item-own']);
  expect((await run(customer, 'listItemClaims', {})).claims.map(row => row.id)).toEqual(['claim-own']);
  expect(await run(customer, 'getWorkplaceItem', { id: 'item-own' })).toMatchObject({ description: report.description });
  expect(await run(customer, 'getItemClaim', { id: 'claim-own' })).toMatchObject({ ownership: 'Private mark' });
  for (const name of ['staff', 'guest', 'unknown', 'ambiguous']) {
    await expect(run(customer, 'getWorkplaceItem', { id: 'item-' + name })).rejects.toMatchObject(denied);
    await expect(run(customer, 'getItemClaim', { id: 'claim-' + name })).rejects.toMatchObject(denied);
  }
  await expect(service.readReportDraft(report.reportRef, customer)).rejects.toMatchObject(denied);
  await expect(service.saveReportDraft(report, 1, customer)).rejects.toMatchObject(denied);
  const reopened = createService(defaults(), store.context(staff));
  expect(await reopened.readReportDraft(report.reportRef, staff)).toMatchObject({ form: report, version: 1 });
  expect(await runner(reopened)(staff, 'getWorkplaceItem', { id: 'item-staff' }))
    .toMatchObject({ description: report.description });
});

it('binds a keyed receipt digest and treats a lost relational race as a conflict', async () => {
  const store = records();
  const db = store.context(reception);
  await award(db, 'item', 'claim');
  await release(db, 'item', 'claim', 'protected-reference');
  expect(store.query.mock.calls[1][1]).toEqual(['item', 'claim', expect.stringMatching(/^[0-9a-f]{64}$/)]);
  store.query.mockResolvedValue({ rowCount: 0 });
  await expect(award(db, 'item', 'other')).rejects.toMatchObject({ code: 'CONFLICT' });
  await expect(release(db, 'item', 'claim', 'other')).rejects.toMatchObject({ code: 'CONFLICT' });
});
