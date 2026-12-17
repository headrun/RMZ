import { operations as op } from '@rmz/contracts';
import { expect, it, vi } from 'vitest';
import { PendingAction, type Pending } from '../src/index.ts';
import { actor, binding, identity, instant, provision } from './fixture.ts';

const current = op.getParcelPickupCode.example.output;
const parcel = { ...op.decideParcelRelease.example.output, version: current.version };
const valet = { ...op.requestValetReturn.example.output, payer: 'EMPLOYEE',
  service: { mode: 'VALET', custody: { state: 'REQUESTED', readyAt: new Date(instant).toISOString() } } };
const pin = op.getValetPin.example.output;
const food = op.getFoodOrder.example.output;
const code = { ...op.getFoodPickupCode.example.output, expiresAt: current.expiresAt };

it('E09 E14 E19 issue a fresh, uncached read for every reveal and never journal a credential', async () => {
  const f = provision(req => {
    if (req.path.endsWith('/pin')) return pin;
    if (req.path.includes('/parking/')) return valet;
    if (req.path.includes('/parcels')) return req.path.endsWith('/pickup-code') ? current : { parcels: [parcel] };
    return req.path.endsWith('/pickup-code') ? code : food;
  });
  const spy = vi.spyOn(f.options.identity.api, 'call');
  const e = await f.start();
  for (let n = 0; n < 2; n++) {
    expect(await e.parcels.pickupCode(parcel.id)).toEqual(current);
    expect(await e.mobility.pin(valet.id)).toEqual(pin);
    expect(await e.cafeteria.pickupCode(food.orderId)).toEqual(code);
  }
  const sensitive = spy.mock.calls.filter(([operation]) =>
    ['getFoodPickupCode', 'getValetPin', 'getParcelPickupCode'].includes(operation));
  expect(sensitive).toHaveLength(6);
  for (const [, , options] of sensitive) {
    expect(options?.refresh).toBe(true);
    expect(options?.signal).toBeInstanceOf(AbortSignal);
    expect(options?.previous).toBeUndefined();
  }
  expect(f.pending.reserve).not.toHaveBeenCalled();
  expect(f.requests.every(req => req.method === 'GET' && !req.headers['if-none-match'])).toBe(true);
  await e.close();
});

it('E09 E14 deny stale or ineligible credentials without retaining a previously valid secret', async () => {
  let mismatch = false;
  let expired = false;
  const f = provision(req => {
    if (req.path.endsWith('/pin')) return { ...pin, id: mismatch ? 'foreign' : pin.id,
      expiresAt: expired ? new Date(instant).toISOString() : pin.expiresAt };
    if (req.path.endsWith('/pickup-code')) return { ...current, version: mismatch ? 100 : current.version,
      expiresAt: expired ? new Date(instant).toISOString() : current.expiresAt };
    if (req.path.includes('/parcels')) return { parcels: [parcel] };
    return valet;
  });
  const e = await f.start();
  mismatch = true;
  await expect(e.parcels.pickupCode(parcel.id)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(e.mobility.pin(valet.id)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  mismatch = false;
  expired = true;
  await expect(e.parcels.pickupCode(parcel.id)).rejects.toMatchObject({ code: 'EXPIRED' });
  await expect(e.mobility.pin(valet.id)).rejects.toMatchObject({ code: 'EXPIRED' });
  await e.close();
  const denied = provision(req => req.path.includes('/parcels') ? { parcels: [{ ...parcel, release: 'DECLINED' }] } :
    { ...valet, service: { mode: 'VALET', custody: { state: 'REQUESTED' } } });
  const other = await denied.start();
  await expect(other.parcels.pickupCode(parcel.id)).rejects.toMatchObject({ code: 'CONFLICT' });
  await expect(other.mobility.pin(valet.id)).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(denied.requests.some(r => r.path.endsWith('/pin') || r.path.endsWith('/pickup-code'))).toBe(false);
  await other.close();
});

it('E09 discards a late PIN when the authenticated employee leaves', async () => {
  let started!: (signal: AbortSignal) => void;
  let release!: (value: typeof pin) => void;
  const arrived = new Promise<AbortSignal>(resolve => { started = resolve; });
  const delayed = new Promise<typeof pin>(resolve => { release = resolve; });
  const f = provision(req => {
    if (!req.path.endsWith('/pin')) return valet;
    started(req.signal);
    return delayed;
  });
  const e = await f.start();
  const rejected = expect(e.mobility.pin(valet.id)).rejects.toMatchObject({ name: 'InactiveSessionError' });
  const signal = await arrived;
  await e.close();
  expect(signal.aborted).toBe(true);
  release(pin);
  await rejected;
});

it('E11 uses the reviewed member and channel and recovers one lost reissue without another delivery', async () => {
  const { input, output } = op.reissueVisitMember.example;
  let lost = false;
  const f = provision(req => {
    if (req.method === 'POST') {
      if (lost) throw new Error('Interrupted');
      return output;
    }
    return { outcome: { state: 'COMMITTED', resultId: input.memberId, version: 3 } };
  });
  const e = await f.start();
  expect(await e.visitors.reissue(input)).toEqual(output);
  lost = true;
  const failure = await e.visitors.reissue({ ...input, expectedVersion: output.version, channel: 'SMS' })
    .catch(error => error);
  expect(failure).toBeInstanceOf(PendingAction);
  expect(JSON.stringify(failure.reference)).not.toContain('SMS');
  expect(await e.recover(failure.reference)).toMatchObject({ resultId: input.memberId, version: 3 });
  expect(f.pending.open.size).toBe(0);
  expect(f.requests.filter(row => row.method === 'POST')).toHaveLength(2);
  await e.close();
});

const desk = { ...actor, grantId: 'desk-grant', resource: 'desk-a', permissions: [
  op.listWorkplaceItems.permission, op.createItemClaim.permission, op.getItemClaim.permission,
  op.listItemClaims.permission, op.getWorkplaceOperation.permission,
] };
const issued = { ...identity, grants: [...identity.grants, {
  ...identity.grants[0], grantId: desk.grantId, resourceId: desk.resource,
}] };
const item = { ...op.listWorkplaceItems.example.output.items[0], matched: true };
const claim = op.createItemClaim.example;
const detail = op.getItemClaim.example.output;

it('E25 keeps desk claims and tower items isolated even if the same ID appears in both catalogues', async () => {
  const original = { ...item, matched: undefined, version: 7 };
  const tower = binding(req => req.path.endsWith('/auth/session') ? issued :
    { items: [original], nextCursor: null });
  let matched = false;
  let cycle = false;
  const foundDesk = binding(req => {
    if (req.path.endsWith('/items')) return { items: [{ ...item, matched }], nextCursor: null };
    if (req.method === 'POST') return claim.output;
    if (req.path.endsWith('/claims')) return { claims: [], nextCursor: 'second' };
    if (req.path.includes('?cursor=')) return cycle ? { claims: [], nextCursor: 'second' } :
      { claims: [claim.output], nextCursor: null };
    return detail;
  }, desk);
  const f = provision(vi.fn(), { identity: tower, foundDesk });
  const e = await f.start();
  const found = e.workplace.found;
  expect((await e.workplace.items()).items[0].version).toBe(7);
  await expect(found.claim(claim.input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(f.pending.reserve).not.toHaveBeenCalled();
  matched = true;
  expect((await found.items()).items).toEqual([item]);
  expect(await found.claim(claim.input)).toEqual(detail);
  expect(await found.claimFor(item.id)).toEqual(claim.output);
  expect(await found.claimFor('missing')).toBeUndefined();
  cycle = true;
  await expect(found.claimFor('missing')).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(f.pending.reserve.mock.calls[0][0]).toMatchObject({ foundDesk: true, resource: desk.resource, grantId: desk.grantId });
  await e.close();
  expect(foundDesk.api.matches(desk)).toBe(false);
});

it('E25 recovers a lost desk claim under the original matched grant and excludes ownership notes from the journal', async () => {
  const tower = () => binding(req => {
    if (req.path.endsWith('/auth/session')) return issued;
    throw new Error('Unexpected tower read');
  });
  const first = provision(vi.fn(), { identity: tower(), foundDesk: binding(req => {
    if (req.method === 'POST') throw new Error('Interrupted');
    return { items: [item], nextCursor: null };
  }, desk) });
  const e = await first.start();
  const failure = await e.workplace.found.claim(claim.input).catch(error => error);
  expect(failure).toBeInstanceOf(PendingAction);
  const ref: Pending = failure.reference;
  expect(JSON.stringify(ref)).not.toContain(claim.input.ownership);
  await e.close();

  const retired = await provision(vi.fn(), { identity: tower() }).start();
  await expect(retired.recover(ref)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await retired.close();
  const second = provision(vi.fn(), { identity: tower(), journal: first.pending, foundDesk: binding(req => {
    if (req.method !== 'GET') throw new Error('Never replay');
    if (req.path.endsWith(ref.operationId)) return { result: { state: 'COMMITTED', recordId: detail.id, version: 1 } };
    return detail;
  }, desk) });
  const resumed = await second.start();
  await expect(resumed.recover({ ...ref, foundDesk: undefined })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(await resumed.recover(ref)).toEqual(detail);
  expect(first.pending.open.size).toBe(0);
  await resumed.close();
});

it('E24 E25 returns scoped photo references only after reading the matching current record', async () => {
  const request = op.createServiceRequest.example;
  const report = op.reportWorkplaceItem.example;
  const photoRef = 'synthetic-file';
  const f = provision(req => {
    if (req.path.includes('/requests')) return req.method === 'POST' ? { ...request.output, towerId: actor.resource } :
      { ...op.getServiceRequest.example.output, towerId: actor.resource, photoRef };
    if (req.method === 'POST') return report.output;
    if (req.path.endsWith('/items')) return { items: [report.output], nextCursor: null };
    return { ...op.getWorkplaceItem.example.output, photoRef };
  });
  const e = await f.start();
  expect((await e.workplace.raise({ ...request.input, photoRef })).photoRef).toBe(photoRef);
  expect(await e.workplace.report({ ...report.input, photoRef })).toEqual(report.output);
  expect((await e.workplace.item(report.output.id)).photoRef).toBe(photoRef);
  await expect(e.workplace.item('other')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(JSON.stringify(f.pending.reserve.mock.calls)).not.toContain(photoRef);
  await e.close();
});

it('E01 refreshes the primary membership and immediately locks when a secondary grant disappears', async () => {
  let lost = false;
  const f = provision(vi.fn(), { identity: binding(() => lost ? identity : issued), foundDesk: binding(vi.fn(), desk) });
  const e = await f.start();
  expect(await e.access.membership()).toEqual(identity.grants[0]);
  lost = true;
  await expect(e.access.membership()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(f.onLock).toHaveBeenCalledOnce();
  expect(e.signal.aborted).toBe(true);
  await expect(e.workplace.found.items()).rejects.toMatchObject({ name: 'InactiveSessionError' });
});
