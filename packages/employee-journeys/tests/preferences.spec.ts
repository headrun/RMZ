import { operations as op, type Output } from '@rmz/contracts';
import { expect, it } from 'vitest';
import { PendingAction, type Pending } from '../src/index.ts';
import { instant, provision } from './fixture.ts';

const preferences = op.getNotificationPreferences.example.output;
const change = op.updateNotificationPreferences.input.parse(op.updateNotificationPreferences.example.input);
const updated = op.updateNotificationPreferences.example.output;
const activity = op.listActivityNotifications.example.output;
const mark = op.markNotificationsRead.input.parse(op.markNotificationsRead.example.input);

it('E04 sends only permitted versioned preferences and checks the returned receipt', async () => {
  let locked = true;
  const f = provision(r => r.method === 'POST' ? updated : {
    ...preferences, settings: preferences.settings.map(row => ({ ...row, locked })),
  });
  const employee = await f.start();
  const notifications = employee.notifications;
  await expect(notifications.update(change)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(notifications.update({ ...change, changes: [...change.changes, ...change.changes] }))
    .rejects.toMatchObject({ code: 'INVALID_INPUT' });
  locked = false;
  await expect(notifications.update({ ...change, expectedVersion: 10 })).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  expect(f.pending.reserve).not.toHaveBeenCalled();
  const request = notifications.update(change);
  await expect(notifications.update(change)).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(await request).toEqual(updated);
  expect(f.pending.open.size).toBe(0);
  expect(f.requests.filter(row => row.method === 'POST')).toHaveLength(1);
  await employee.close();
});

it('E04 marks only currently visible IDs and retains a mismatched receipt for reconciliation', async () => {
  let mismatch = false;
  const f = provision(r => r.method === 'GET' ? activity : mismatch ? { ids: ['unrelated'] } : mark);
  const e = await f.start();
  await expect(e.notifications.markRead({ ids: ['foreign'] })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(e.notifications.markRead({ ids: [...mark.ids, ...mark.ids] })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  expect(f.pending.reserve).not.toHaveBeenCalled();
  expect(await e.notifications.markRead(mark)).toEqual(mark);
  mismatch = true;
  await expect(e.notifications.markRead(mark)).rejects.toBeInstanceOf(PendingAction);
  expect(f.pending.open.size).toBe(1);
  await e.close();
});

it.each(['markNotificationsRead', 'updateNotificationPreferences'] as const)(
  'E04 recovers %s by original operation and verified read only, keeping unknown outcomes across restart',
  async operation => {
    const settings = operation === 'updateNotificationPreferences';
    const before = provision(r => {
      if (r.method === 'POST') throw new Error('Interrupted');
      return settings ? preferences : activity;
    });
    const first = await before.start();
    const failure = await (settings ? first.notifications.update(change) : first.notifications.markRead(mark))
      .catch(error => error);
    expect(failure).toBeInstanceOf(PendingAction);
    const ref: Pending = failure.reference;
    expect(JSON.stringify(ref)).not.toMatch(/ORDERS|PUSH|notice-901|order-1|enabled|expectedVersion/);
    await first.close();
    let outcome: Output<'getNotificationOperation'>['outcome'] = { status: 'MISSING' };
    const read = { items: activity.items.map(item => ({ ...item, read: true })) };
    const after = provision(r => {
      if (r.path.includes('/operations/')) {
        expect(r.path).toContain('/' + ref.operationId + '?operation=' + operation);
        return { outcome };
      }
      return settings ? updated : read;
    }, { journal: before.pending });
    const e = await after.start();
    await expect(e.recover({ ...ref, grantId: 'other' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await e.recover(ref)).toEqual(outcome);
    outcome = { status: 'COMMITTED', id: 'other', version: 2 };
    await expect(e.recover(ref)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(before.pending.open.has(ref.operationId)).toBe(true);
    outcome = { ...outcome, id: ref.operationId };
    expect(await e.recover(ref)).toEqual(settings ? updated : read);
    expect(before.pending.open.size).toBe(0);
    expect(after.requests.every(r => r.method === 'GET')).toBe(true);
    await e.close();
  });

it('E07 acknowledges one active drill and never turns an emergency, dismissal or earlier revision into consent', async () => {
  const drill = op.listCampusAlerts.example.output.alerts[0];
  const command = op.acknowledgeCampusAlert.example.input;
  let alert: Output<'listCampusAlerts'>['alerts'][number] = drill;
  const f = provision(r => r.method === 'POST' ? op.acknowledgeCampusAlert.example.output : { alerts: [alert] });
  const e = await f.start();
  await expect(e.access.acknowledge({ ...command, expectedVersion: 2 })).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  alert = { ...drill, kind: 'EMERGENCY' };
  await expect(e.access.acknowledge(command)).rejects.toMatchObject({ code: 'CONFLICT' });
  alert = { ...drill, expiresAt: new Date(instant).toISOString() };
  await expect(e.access.acknowledge(command)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(f.pending.reserve).not.toHaveBeenCalled();
  alert = drill;
  expect(await e.access.acknowledge(command)).toEqual(op.acknowledgeCampusAlert.example.output);
  expect(f.pending.open.size).toBe(0);
  await e.close();
});

it('E07 recovers a drill acknowledgement only for the requested broadcast', async () => {
  let resultId = 'other';
  const f = provision(req => {
    if (req.method === 'POST') throw new Error('Interrupted');
    if (req.path.includes('access-operations')) return {
      operationId: req.path.split('/').at(-1), resultId, status: 'COMMITTED', version: 1,
    };
    return op.listCampusAlerts.example.output;
  });
  const e = await f.start();
  const command = op.acknowledgeCampusAlert.example.input;
  const failure = await e.access.acknowledge(command).catch(error => error);
  expect(failure).toBeInstanceOf(PendingAction);
  await expect(e.recover(failure.reference)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(f.pending.open.size).toBe(1);
  resultId = command.id;
  await expect(e.recover(failure.reference)).resolves.toMatchObject({ resultId });
  expect(f.pending.open.size).toBe(0);
  expect(f.requests.filter(r => r.method === 'POST')).toHaveLength(1);
  await e.close();
});
