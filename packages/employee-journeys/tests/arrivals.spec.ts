import { operations as op, type Output } from '@rmz/contracts';
import { expect, it, vi } from 'vitest';
import { PendingAction } from '../src/index.ts';
import { actor, binding, identity, instant, provision } from './fixture.ts';

const permit = op.preapproveVehicleVisit.input.parse(op.preapproveVehicleVisit.example.input);
const held = { ...op.reserveEvSlot.example.output, settlement: {
  state: 'PENDING', obligationId: 'due-3', feePaise: 3000, cashPaise: 3000, benefitPaise: 0,
} };
const funded = { ...held, version: 2, settlement: { ...held.settlement, state: 'SETTLED', receiptId: 'receipt-3' } };

it('E10 reserves the latest EV slot, waits for confirmed settlement and verifies the meter after interruption', async () => {
  let state = held;
  const f = provision(req => {
    if (req.path.endsWith('/vehicles')) return op.listMobilityVehicles.example.output;
    if (req.path.includes('/slots?')) return op.listEvSlots.example.output;
    if (req.path.endsWith('/reservations')) return req.method === 'GET' ? { reservations: [state] } : state;
    if (req.path.endsWith('/confirmation')) return { ...state, state: 'CONFIRMED', version: 3 };
    if (req.path.endsWith('/cancellation')) return { ...state, state: 'CANCELLED', version: 3 };
    return state;
  });
  const e = await f.start();
  const ev = e.mobility.ev;
  const { vehicles } = await ev.vehicles();
  const [slot] = (await ev.slots({ from: new Date(instant).toISOString() })).slots;
  const row = await ev.reserve({ slotId: slot.id, vehicleId: vehicles[0].id, expectedVersion: slot.version });
  expect((await ev.history()).reservations[0].id).toBe(row.id);
  await expect(ev.confirm({ id: row.id, expectedVersion: 1 })).rejects.toMatchObject({ code: 'CONFLICT' });
  state = funded;
  await expect(ev.confirm({ id: row.id, expectedVersion: 1 })).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  expect(await ev.confirm({ id: row.id, expectedVersion: 2 })).toMatchObject({ state: 'CONFIRMED' });
  state = { ...funded, ...op.getEvReservation.example.output, settlement: funded.settlement };
  expect((await ev.reservation(row.id)).reading).toEqual(op.getEvReservation.example.output.reading);
  await expect(ev.cancel({ id: row.id, expectedVersion: state.version })).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(f.requests.filter(r => r.method === 'POST')).toHaveLength(2);
  await e.close();
});

it('E10 recovers an interrupted EV hold by original slot and cancels only the resulting reservation', async () => {
  const f = provision(req => {
    if (req.path.endsWith('/reservations')) throw new Error('Lost receipt');
    if (req.path.includes('/operations/')) return { id: req.path.split('/').at(-1),
      result: { state: 'COMMITTED', entityId: held.id, version: 1 } };
    if (req.path.endsWith('/cancellation')) return { ...held, state: 'CANCELLED', version: 2 };
    return held;
  });
  const e = await f.start();
  const failure = await e.mobility.ev.reserve(op.reserveEvSlot.example.input).catch(error => error);
  expect(failure).toBeInstanceOf(PendingAction);
  expect(await e.recover(failure.reference)).toMatchObject({ id: held.id, state: 'HELD' });
  expect(await e.mobility.ev.cancel({ id: held.id, expectedVersion: 1 })).toMatchObject({ state: 'CANCELLED' });
  expect(f.pending.open.size).toBe(0);
  await e.close();
});

it('E13 uses the assigned gate grant, suppresses stale vehicle permits and resolves a lost revocation on that grant', async () => {
  const gate = { ...actor, resource: permit.gateId, grantId: 'gate-member', permissions: [
    op.preapproveVehicleVisit.permission, op.listVehiclePreapprovals.permission,
    op.revokeVehiclePreapproval.permission, op.getVisitorOperationStatus.permission,
  ] };
  const approved = op.preapproveVehicleVisit.example.output;
  const requests: string[] = [];
  const endpoint = binding(req => {
    requests.push(req.path);
    if (req.path.includes('/visitor-operations/')) return { outcome: { state: 'COMMITTED', resultId: approved.id, version: 2 } };
    if (req.path.includes('/revocations')) throw new Error('Lost receipt');
    if (req.method === 'POST') return approved;
    return { permits: [approved, { ...approved, endsAt: new Date(instant).toISOString() }, { ...approved, state: 'REVOKED' }] };
  }, gate);
  const root = binding(() => ({ ...identity, grants: [...identity.grants,
    { ...identity.grants[0], grantId: gate.grantId, resourceId: gate.resource }] }));
  const f = provision(vi.fn(), { identity: root, actions: {
    preapproveVehicleVisit: endpoint, listVehiclePreapprovals: endpoint, revokeVehiclePreapproval: endpoint,
  } });
  const e = await f.start();
  const vehicles = e.visitors.vehicles;
  await expect(vehicles.approve({ ...permit, endsAt: permit.startsAt })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  await expect(vehicles.approve({ ...permit, gateId: 'another-gate' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(requests).toHaveLength(0);
  const receipt = await vehicles.approve(permit);
  expect((await vehicles.permits()).permits).toEqual([approved]);
  const failure = await vehicles.revoke({ id: receipt.id, expectedVersion: receipt.version }).catch(error => error);
  expect(failure).toBeInstanceOf(PendingAction);
  expect(await e.recover(failure.reference)).toMatchObject({ resultId: receipt.id, state: 'COMMITTED' });
  expect(requests.filter(path => path.endsWith('/revocations'))).toHaveLength(1);
  expect(requests.at(-1)).toContain('/visitor-operations/');
  await e.close();
});

it('E14 gives the recipient a decision and separate challenge request only while the parcel is held', async () => {
  let parcel: Output<'listParcels'>['parcels'][number] = op.listParcels.output.parse(op.listParcels.example.output).parcels[0];
  const f = provision(req => {
    if (req.method === 'GET') return { parcels: [parcel] };
    if (req.path.endsWith('/pickup-codes')) {
      parcel = { ...parcel, version: parcel.version + 1 };
      return op.requestParcelPickupCode.example.output;
    }
    if (req.path.endsWith('/release-decisions')) {
      parcel = { ...parcel, version: parcel.version + 1, release: JSON.parse(req.body!).decision };
      return parcel;
    }
    throw new Error();
  });
  const e = await f.start();
  const { id } = parcel;
  await expect(e.parcels.requestCode({ id, expectedVersion: 1, reason: 'INITIAL' }))
    .rejects.toMatchObject({ code: 'CONFLICT' });
  expect((await e.parcels.decide({ id, expectedVersion: 1, decision: 'APPROVED' })).release).toBe('APPROVED');
  const receipt = await e.parcels.requestCode({ id, expectedVersion: 2, reason: 'INITIAL' });
  expect(receipt).not.toHaveProperty('pickupCode');
  expect((await e.parcels.decide({ id, expectedVersion: 3, decision: 'DECLINED' })).release).toBe('DECLINED');
  await expect(e.parcels.requestCode({ id, expectedVersion: 4, reason: 'LOST' })).rejects.toMatchObject({ code: 'CONFLICT' });
  parcel = { ...parcel, state: 'COLLECTED' };
  await expect(e.parcels.decide({ id, expectedVersion: 4, decision: 'APPROVED' })).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(f.requests.filter(r => r.path.endsWith('/pickup-codes'))).toHaveLength(1);
  expect(f.requests.some(r => r.path.endsWith('/collections'))).toBe(false);
  await e.close();
});

it('E14 recovers a lost replacement-code response from the original operation without sending another challenge', async () => {
  const approved = op.decideParcelRelease.example.output;
  let version = approved.version;
  const f = provision(req => {
    if (req.method === 'POST') { version++; throw new Error('Lost intent receipt'); }
    if (req.path.includes('visitor-operations/')) return { outcome: { state: 'COMMITTED', resultId: approved.id, version } };
    return { parcels: [{ ...approved, version }] };
  });
  const e = await f.start();
  const failure = await e.parcels.requestCode({ id: approved.id, expectedVersion: version, reason: 'LOST' })
    .catch(error => error);
  expect(failure).toBeInstanceOf(PendingAction);
  expect(await e.recover(failure.reference)).toMatchObject({ id: approved.id, version, state: 'HELD' });
  expect(f.pending.open.size).toBe(0);
  expect(f.requests.filter(r => r.method === 'POST')).toHaveLength(1);
  await e.close();
});

it('E10 uses only the current EV obligation while the hold is live', async () => {
  const source = { sourceType: 'EV', sourceId: held.id } as const;
  const due = held.settlement.obligationId;
  let expired = false;
  const f = provision(req => {
    if (req.path.endsWith('/methods')) return op.getPaymentMethods.example.output;
    if (req.path.includes('/payment-intents/')) return { ...op.createPaymentIntent.example.output, ...source,
      grossPaise: 3000, cashDuePaise: 3000, discountPaise: 0, obligationId: req.path.split('/').at(-1) };
    return expired ? { ...held, holdExpiresAt: new Date(instant).toISOString() } : held;
  });
  const e = await f.start();
  await expect(e.checkout.review(source, 'another')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect((await e.checkout.review(source, due)).intent.cashDuePaise).toBe(3000);
  expired = true;
  await expect(e.checkout.review(source, due)).rejects.toMatchObject({ code: 'EXPIRED' });
  expect(f.requests.every(r => r.method === 'GET')).toBe(true);
  await e.close();
});
