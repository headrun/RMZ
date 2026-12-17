import { operations as op, type Output } from '@rmz/contracts';
import { expect, it } from 'vitest';
import { PendingAction } from '../src/index.ts';
import { instant, provision } from './fixture.ts';

const device = { platform: 'IOS', registrationRef: 'attested-registration' } as const;
const active = op.getNotificationBinding.output.parse(op.getNotificationBinding.example.output);

it('E04 binds only Employee, resolves a host hint against the roster, then refuses revoked hints', async () => {
  let current = active;
  const f = provision(req => {
    if (req.path.endsWith('/bindings')) {
      const input = JSON.parse(req.body!);
      current = { ...current, id: input.bindingId };
      return current;
    }
    if (req.path.endsWith('/revoke')) {
      current = { ...current, state: 'REVOKED', version: 2 };
      return current;
    }
    if (req.path.includes('/hints/')) return { ...op.resolveNotificationHint.example.output, targetId: 'visit-1' };
    if (req.path.includes('/visits?')) return op.listExpectedVisitors.example.output;
    return current;
  });
  const e = await f.start();
  const record = await e.notifications.bind(device);
  expect(JSON.parse(f.requests[1].body!)).toEqual({ ...device, app: 'employee', bindingId: record.id });
  const hint = { id: 'hint', bindingId: record.id };
  await expect(e.notifications.open(hint)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  const window = op.listExpectedVisitors.example.input;
  expect(await e.notifications.open(hint, window)).toMatchObject({ target: 'VISIT', record: { id: 'visit-1' } });
  expect(await e.notifications.revoke({ id: record.id, expectedVersion: 1 })).toMatchObject({ state: 'REVOKED' });
  await expect(e.notifications.open(hint, window)).rejects.toMatchObject({ code: 'EXPIRED' });
  expect(f.requests.filter(r => r.path.includes('/visits?'))).toHaveLength(1);
  expect(f.requests.every(r => !r.path.includes(device.registrationRef))).toBe(true);
  await e.close();
});

it('E04 suppresses a late destination reply when the employee binding changes during refresh', async () => {
  let reads = 0;
  const f = provision(req => {
    if (req.path.includes('/bindings/')) return ++reads === 1 ? active : { ...active, version: 2, state: 'REVOKED' };
    if (req.path.includes('/hints/')) return { id: 'message-id', version: 1, target: 'ORDER', targetId: 'meal-42' };
    return op.getFoodOrder.example.output;
  });
  const e = await f.start();
  await expect(e.notifications.open({ bindingId: active.id, id: 'opaque' })).rejects.toMatchObject({ code: 'EXPIRED' });
  expect(reads).toBe(2);
  expect(f.requests.filter(req => req.path.endsWith('/meal-42'))).toHaveLength(1);
  await e.close();
});

it('E04 checks an interrupted registration using only the preallocated binding ID', async () => {
  const f = provision(req => {
    if (req.method === 'POST') throw new Error('Lost receipt');
    return { ...active, id: req.path.split('/').at(-1) };
  });
  const e = await f.start();
  const lost = await e.notifications.bind(device).catch(e => e);
  expect(lost).toBeInstanceOf(PendingAction);
  expect(JSON.stringify(lost.reference)).not.toContain(device.registrationRef);
  expect(await e.recover(lost.reference)).toMatchObject({ state: 'ACTIVE', id: lost.reference.businessId });
  expect(f.pending.open.size).toBe(0);
  expect(f.requests.filter(req => req.method === 'POST')).toHaveLength(1);
  await e.close();
});

it('E04 refuses expired bindings and expired emergency alerts after a missed push', async () => {
  let current: Output<'getNotificationBinding'> = { ...active, expiresAt: new Date(instant).toISOString() };
  const f = provision(req => {
    if (req.path.includes('/bindings/')) return current;
    if (req.path.includes('/hints/')) return { ...op.resolveNotificationHint.example.output, target: 'NOTICE', targetId: 'alert1' };
    return { alerts: [{ ...op.listCampusAlerts.example.output.alerts[0], expiresAt: new Date(instant).toISOString() }] };
  });
  const e = await f.start();
  const open = () => e.notifications.open({ id: 'opaque-hint', bindingId: active.id });
  await expect(open()).rejects.toMatchObject({ code: 'EXPIRED' });
  current = active;
  await expect(open()).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(f.requests.filter(req => req.path.includes('/hints/'))).toHaveLength(1);
  await e.close();
});
