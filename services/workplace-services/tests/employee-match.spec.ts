import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import type { Authority } from '@rmz/contracts/core';
import type { WorkplaceOptions } from '../src/index.ts';
import { actor, employee, fixture, guard, makePlace, opening, reception, report, visitor, worker } from './fixtures.ts';

const tower = { tenant: employee.tenant, campus: employee.campus, resource: employee.resource };
const desk = { ...reception, resource: 'desk-a' };
const owner = { ...employee, resource: desk.resource, grantId: 'employee-desk' };
const denied = { code: 'FORBIDDEN' };
const lost = { ...report, kind: 'LOST', description: 'Private mark', photoRef: 'proof-ITEM_PHOTO' };
const found = (matchedLostReportId: string) => ({ ...report, reportRef: randomUUID(), matchedLostReportId });

function setup(extra: WorkplaceOptions = {}) {
  return fixture({
    approvedMap: ({ tenant, campus, resource }) => ({
      tenant, campus, resource, version: 1, locations: [makePlace(report.locationId, 'LANDMARK', resource)], edges: [],
    }),
    lostReportSource: a => a.resource === desk.resource && a.shiftId === desk.shiftId ? tower : undefined,
    employeeItemGrant: (_, principal, resource, permission) =>
      [employee, owner].find(grant => grant.principal === principal && grant.resource === resource &&
        grant.permissions.includes(permission)),
    ...extra,
  });
}

it('matches by exact employee filing with one intake and one verified return, without disclosing the link', async () => {
  const { run, service } = setup();
  const original = await run(employee, 'reportWorkplaceItem', lost);
  expect((await run(desk, 'listWorkplaceItems', {})).items).toEqual([original]);
  await expect(run(desk, 'getWorkplaceItem', { id: original.id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  const intake = found(original.id);
  const draftActor = { ...desk, permissions: [...desk.permissions, 'workplace-services.saveReportDraft'] };
  await expect(service.saveReportDraft(intake, 0, draftActor)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  const action = randomUUID();
  const item = await run(desk, 'reportWorkplaceItem', intake, action);
  expect(await run(desk, 'reportWorkplaceItem', intake, action)).toEqual(item);
  await expect(run(desk, 'reportWorkplaceItem', found(original.id))).rejects.toMatchObject({ code: 'CONFLICT' });
  expect((await run(desk, 'listWorkplaceItems', {})).items).toEqual([item]);
  expect(await run(desk, 'getWorkplaceItem', { id: item.id })).toEqual({ ...item, description: report.description });
  expect((await run(owner, 'listWorkplaceItems', {})).items).toEqual([]);
  const claim = { itemId: item.id, ownership: 'Unique stitching' };
  await expect(run(owner, 'createItemClaim', claim)).rejects.toMatchObject({ code: 'CONFLICT' });
  const held = await run(desk, 'acceptItemCustody', { id: item.id, expectedVersion: 1 });
  expect((await run(owner, 'listWorkplaceItems', {})).items).toEqual([{ ...held, matched: true }]);
  for (const other of [actor('employee', 'peer', { resource: desk.resource }),
    { ...owner, grantId: 'replacement' }, { ...owner, grantVersion: 2 }, { ...visitor, resource: desk.resource }]) {
    expect((await run(other, 'listWorkplaceItems', {})).items).toEqual([]);
    await expect(run(other, 'createItemClaim', claim)).rejects.toMatchObject(denied);
  }
  const filing = await run(owner, 'createItemClaim', claim);
  const verified = await run(desk, 'reviewItemClaim', { id: filing.id, expectedVersion: 1,
    decision: 'VERIFY', decisionRef: 'proof-VERIFY' });
  const receipt = { id: filing.id, expectedVersion: verified.version, expectedItemVersion: held.version,
    receiptRef: 'proof-RETURN' };
  const key = randomUUID();
  const returned = await run(desk, 'recordItemReturn', receipt, key);
  expect(returned.state).toBe('RETURNED');
  expect(await run(desk, 'recordItemReturn', receipt, key)).toEqual(returned);
  expect((await run(owner, 'listWorkplaceItems', {})).items).toEqual([]);
  expect(await run(owner, 'getItemClaim', { id: filing.id })).toEqual({ ...returned, ownership: claim.ownership });
  expect((await run(employee, 'listWorkplaceItems', {})).items).toEqual([original]);
});

it('keeps the trusted seed path separate and rejects guessed references, caller identity and unassigned desks', async () => {
  const { run } = setup({ matchRecipient: () => 'trusted-seed' });
  const original = await run(employee, 'reportWorkplaceItem', lost);
  const submission = found(original.id);
  const seed = await run(desk, 'reportWorkplaceItem', report);
  await run(desk, 'acceptItemCustody', { id: seed.id, expectedVersion: seed.version });
  const seeded = { ...owner, principal: 'trusted-seed' };
  expect((await run(seeded, 'listWorkplaceItems', {})).items).toMatchObject([{ id: seed.id, matched: true }]);
  expect((await run(owner, 'listWorkplaceItems', {})).items).toEqual([]);
  for (const applicant of [employee, visitor, { ...guard, resource: desk.resource }, { ...desk, shiftId: undefined },
    { ...desk, shiftId: 'stale' }, { ...desk, resource: 'desk-b' }, { ...desk, campus: 'campus-b' },
    { ...desk, tenant: 'tenant-b' }]) {
    await expect(run(applicant, 'reportWorkplaceItem', submission)).rejects.toMatchObject(denied);
  }
  for (const id of [randomUUID(), seed.id, employee.principal, lost.reportRef]) {
    await expect(run(desk, 'reportWorkplaceItem', found(id))).rejects.toMatchObject(denied);
  }
  await expect(run(desk, 'reportWorkplaceItem', { ...submission, kind: 'LOST' })).rejects.toMatchObject(denied);
  await expect(run(desk, 'reportWorkplaceItem', { ...submission, matchRecipient: 'forged' }))
    .rejects.toMatchObject({ code: 'INVALID_INPUT' });
  const item = await run(desk, 'reportWorkplaceItem', submission);
  await run(desk, 'acceptItemCustody', { id: item.id, expectedVersion: 1 });
  expect((await run(owner, 'listWorkplaceItems', {})).items).toMatchObject([{ id: item.id }]);
  expect((await run(seeded, 'listWorkplaceItems', {})).items).toMatchObject([{ id: seed.id }]);
});

it('hides nonemployee or wrong-tower reports and requires live, unrevoked original and claim grants', async () => {
  let directory: Authority[] = [];
  const { run, service } = setup({
    employeeItemGrant: (_, __, resource) => directory.find(row => row.resource === resource),
  });
  const original = await run(employee, 'reportWorkplaceItem', lost);
  const unrelated = await Promise.all([
    run({ ...employee, resource: 'tower-b' }, 'reportWorkplaceItem', { ...lost, reportRef: randomUUID() }),
    run({ ...guard, principal: employee.principal }, 'reportWorkplaceItem', lost),
    run(visitor, 'reportWorkplaceItem', lost),
    run(employee, 'reportWorkplaceItem', { ...report, reportRef: randomUUID() }),
  ]);
  for (directory of [[], [employee], [owner], [{ ...employee, grantId: 'new' }, owner],
    [{ ...employee, grantVersion: 2 }, owner], [employee, { ...owner, role: 'reception' }],
    [employee, { ...owner, campus: 'campus-b' }], [employee, { ...owner, principal: 'peer' }]]) {
    expect((await run(desk, 'listWorkplaceItems', {})).items).toEqual([]);
    await expect(run(desk, 'reportWorkplaceItem', found(original.id))).rejects.toMatchObject(denied);
  }
  directory = [employee, owner];
  expect((await run(desk, 'listWorkplaceItems', {})).items).toEqual([original]);
  for (const other of unrelated) {
    await expect(run(desk, 'reportWorkplaceItem', found(other.id))).rejects.toMatchObject(denied);
  }
  const intake = found(original.id);
  const key = randomUUID();
  const item = await run(desk, 'reportWorkplaceItem', intake, key);
  await run(desk, 'acceptItemCustody', { id: item.id, expectedVersion: 1 });
  const claim = { itemId: item.id, ownership: 'Private mark' };
  const action = randomUUID();
  const filing = await run(owner, 'createItemClaim', claim, action);
  await service.consume({
    specversion: '1.0', id: 'revocation', type: 'identity.grant.revoked', source: '/services/identity-and-tenancy',
    subject: employee.grantId, tenantid: employee.tenant, campusid: employee.campus, time: new Date(opening).toISOString(),
    entityversion: 2, correlationid: 'trace', causationid: 'cause', schemaversion: '1.0.0',
    datacontenttype: 'application/json', data: { grantId: employee.grantId, principalId: employee.principal },
  }, { ...worker, resource: employee.campus });
  expect((await run(owner, 'listWorkplaceItems', {})).items).toEqual([]);
  expect((await run(owner, 'listItemClaims', {})).claims).toEqual([]);
  await expect(run(owner, 'getItemClaim', { id: filing.id })).rejects.toMatchObject(denied);
  await expect(run(owner, 'createItemClaim', claim, action)).rejects.toMatchObject(denied);
  await expect(run(desk, 'reportWorkplaceItem', intake, key)).rejects.toMatchObject(denied);
  await expect(run(desk, 'reviewItemClaim', { id: filing.id, expectedVersion: 1,
    decision: 'VERIFY', decisionRef: 'proof-VERIFY' })).rejects.toMatchObject(denied);
});

it('expires a desk cursor on a new tower filing or employee departure without any desk writes', async () => {
  let active = true;
  const { run } = setup({ employeeItemGrant: (_, __, resource) =>
    active ? resource === tower.resource ? employee : owner : undefined });
  const add = () => run(employee, 'reportWorkplaceItem', { ...lost, reportRef: randomUUID() });
  for (let i = 0; i < 26; i++) await add();
  const list = () => run(desk, 'listWorkplaceItems', {});
  const first = await list();
  expect(first.items).toHaveLength(25);
  expect((await run(desk, 'listWorkplaceItems', { cursor: first.nextCursor })).items).toHaveLength(1);
  await add();
  await expect(run(desk, 'listWorkplaceItems', { cursor: first.nextCursor })).rejects.toMatchObject({ code: 'EXPIRED' });
  const second = await list();
  active = false;
  await expect(run(desk, 'listWorkplaceItems', { cursor: second.nextCursor })).rejects.toMatchObject({ code: 'EXPIRED' });
  expect((await list()).items).toEqual([]);
});
