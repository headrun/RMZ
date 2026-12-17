import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { onlineManager } from '@tanstack/react-query';
import { createApiClient } from '@rmz/api-clients';
import { operations, type Authority } from '@rmz/contracts';
import { createShiftController, type OperationalApp, type ShiftStorage } from '@rmz/mobile-auth-session';

import { syntheticShift } from '../../../packages/mobile-auth-session/tests/synthetic';
import { parseContext, type PilotContext } from '../client/context';
import { selectDuty, type DutyRole } from '../mobile/duty/grants';
import { createNativeDuty, prepareNativeDuty } from './duty';

const operation = operations.logParcel.permission;
const submission = { operation, businessRef: 'parcel-1' };
const commands = { [operation]: 'physical' } as const;
const duties: [OperationalApp, DutyRole, string][] = [
  ['security', 'guard', 'gate-a'], ['facilities', 'facilities', 'tower-a'],
  ['delivery-runner', 'runner', 'outlet-a'], ['front-office', 'reception', 'desk-a'],
  ['front-office', 'lobby-manager', 'tower-a'], ['parking-valet', 'parking', 'parking-a'],
  ['parking-valet', 'valet', 'parking-a'],
];

function grant(role: DutyRole = 'reception', resource = 'desk-a', suffix = ''): Authority {
  const profile = role + suffix;
  return {
    tenant: 'headrun', campus: 'headrun-pilot', principal: 'pilot-' + profile, role, resource,
    grantId: 'pilot-' + profile + '-' + resource, sessionId: randomUUID(),
    shiftId: 'shift-' + profile, grantVersion: 1, permissions: [
      operation, operations.offerParcelHandover.permission, operations.assignServiceRequest.permission,
    ],
  };
}

function named(actor = grant()): Authority {
  const hash = 'a'.repeat(64);
  return { ...actor, grantId: 'staff-' + hash, shiftId: 'staff-shift-' + hash, principal: randomUUID() };
}

function desk(actor = grant(), app: OperationalApp = 'front-office', options: {
  storage?: ShiftStorage; also?: Authority[]; duties?: PilotContext['duties'];
} = {}) {
  const generation = new AbortController();
  const { sessionId } = actor;
  const context = parseContext(app, {
    portal: app, authorities: [actor, ...(options.also ?? []).map(grant => ({ ...grant, sessionId }))],
    sessionId, expiresAt: new Date(Date.now() + 120_000).toISOString(), duties: options.duties,
  });
  const session = {
    ...context, signal: generation.signal, close: () => generation.abort(),
    revalidate: vi.fn(async () => true),
    createClient: vi.fn((auth: Authority) => createApiClient({
      authority: auth, transport: async () => { throw new Error('Unscheduled call'); },
    })),
  };
  const storage = options.storage ?? syntheticShift(app, actor, commands).storage;
  const device = { app, uuid: randomUUID, storage, logout: vi.fn(async (_app: OperationalApp, _id: string) => {}) };
  const notify = vi.fn();
  const duty = createNativeDuty({ ...device, commands, session, notify });
  const lookup = vi.fn(async ({ operationId }: { operationId: string }) =>
    ({ operationId, resultRef: submission.businessRef, state: 'committed' as 'committed' | 'missing' }));
  const controller = createShiftController(duty.adapter, {
    async connect(auth, signal) {
      const api = await duty.createClient(auth, signal);
      signal.addEventListener('abort', api.close, { once: true });
    },
    lookup,
  });
  async function start() {
    const stop = controller.mount();
    await controller.retryCleanup();
    await controller.resume();
    const shift = controller.getSnapshot();
    if (shift.phase !== 'active') throw new Error('Expected active duty');
    return { stop, shift };
  }
  return { device, storage, duty, session, actor, controller, lookup, notify, start };
}

afterEach(() => { onlineManager.setOnline(true); });

it.each(duties)('%s verifies the exact %s duty and closes the verified client on handover', async (app, role, resource) => {
  const { actor, duty, device, session, storage, start } = desk(named(grant(role, resource)), app);
  expect(duty.choices).toEqual([{ role, relief: false }]);
  expect(duty.scan).toBeUndefined();
  const { shift, stop } = await start();
  expect(session.revalidate).toHaveBeenCalledOnce();
  expect(session.createClient).toHaveBeenCalledWith(actor);
  expect(shift.scope).toMatchObject({ principal: actor.principal, role, resource });
  expect(shift.shiftId).toBe(actor.shiftId);
  expect(duty.replacement()).toBeUndefined();
  expect(duty.facilitiesStaff()).toEqual([]);
  const auth = session.createClient.mock.calls[0][0];
  expect(() => duty.createClient({ ...auth }, shift.signal)).toThrow();
  expect(() => duty.createClient(auth, new AbortController().signal)).toThrow();
  const retiring = shift.lock('handover');
  expect(shift.isCurrent()).toBe(false);
  expect(session.signal.aborted).toBe(true);
  expect(() => duty.createClient(auth, shift.signal)).toThrow();
  await retiring;
  expect(device.logout).toHaveBeenCalledWith(app, actor.sessionId);
  expect(await storage.readRevocation()).toBeNull();
  expect(await storage.readSecret()).toBeNull();
  stop();
});

it('rejects a forged scope, permissionless, stale, duplicate, mixed or malformed grant', () => {
  const { session } = desk();
  const actor = session.authorities[0];
  const staff = named(actor);
  for (const patch of [
    { role: 'guard' }, { resource: 'desk-b' }, { tenant: 'other' }, { campus: 'other' },
    { sessionId: 'stale' }, { permissions: [] }, { principal: 'operator' }, { principal: staff.principal },
    { grantVersion: 0 }, { shiftId: 'shift-reception-b' }, { ...staff, shiftId: 'staff-shift-' + 'b'.repeat(64) },
  ]) {
    expect(selectDuty({ ...session, authorities: [{ ...actor, ...patch }] }, 'front-office', 'reception')).toBeUndefined();
  }
  for (const authorities of [[actor, actor], [actor, staff], [staff, staff]]) {
    expect(selectDuty({ ...session, authorities }, 'front-office', 'reception')).toBeUndefined();
  }
  expect(selectDuty(session, 'security', 'guard')).toBeUndefined();
  session.close();
  expect(selectDuty(session, 'front-office', 'reception')).toBeUndefined();
});

it('projects only the assigned colleague and removes access on retirement', async () => {
  const target = { principal: randomUUID(), shiftId: 'staff-shift-' + 'b'.repeat(64) };
  const deskA = desk(named(), 'front-office', { duties: [{ ...target, slotId: 'pilot-reception-b-desk-a' }] });
  const lobby = desk(named(grant('lobby-manager', 'tower-a')), 'front-office',
    { duties: [{ ...target, slotId: 'pilot-facilities-tower-a' }] });
  expect(deskA.duty.replacement()).toBeUndefined();
  expect(lobby.duty.facilitiesStaff()).toEqual([]);
  const first = await deskA.start();
  const second = await lobby.start();
  expect(deskA.duty.replacement()).toMatchObject({ id: target.principal, assignment: target.shiftId });
  expect(deskA.duty.facilitiesStaff()).toEqual([]);
  expect(lobby.duty.facilitiesStaff()).toEqual([{ id: target.principal, label: 'Tower A technician' }]);
  expect(lobby.duty.replacement()).toBeUndefined();
  deskA.session.close();
  lobby.session.close();
  expect(deskA.duty.replacement()).toBeUndefined();
  expect(lobby.duty.facilitiesStaff()).toEqual([]);
  await Promise.all([deskA.controller.retryCleanup(), lobby.controller.retryCleanup()]);
  first.stop();
  second.stop();
});

it('pins the selected practice grant, including a B-only login, and cannot change it during verification', async () => {
  const second = grant('reception', 'desk-a', '-b');
  const bound = desk(grant(), 'front-office', { also: [second] });
  bound.duty.choose('reception', true);
  bound.session.revalidate.mockImplementationOnce(async () => { bound.duty.choose('reception'); return true; });
  const { shift, stop } = await bound.start();
  expect(shift.scope.principal).toBe(second.principal);
  expect(bound.duty.replacement()).toMatchObject({ assignment: 'shift-reception' });
  await shift.lock('idle');
  await bound.controller.resume();
  expect(bound.controller.getSnapshot().phase).toBe('locked');
  expect(bound.session.createClient).toHaveBeenCalledOnce();
  stop();
  const lone = desk(second);
  expect(lone.duty.choices).toEqual([{ role: 'reception', relief: true }]);
  const current = await lone.start();
  expect(lone.duty.replacement()).toBeUndefined();
  await current.shift.lock();
  current.stop();
});

it('rejects failed or retired writer validation before opening a scoped SDK', async () => {
  for (const retired of [false, true]) {
    const { controller, session, storage } = desk();
    const stop = controller.mount();
    await controller.retryCleanup();
    session.revalidate.mockImplementationOnce(async () => {
      if (retired) session.close();
      return retired;
    });
    await controller.resume();
    await controller.retryCleanup();
    expect(controller.getSnapshot().phase).toBe('locked');
    expect(session.createClient).not.toHaveBeenCalled();
    expect(await storage.readSecret()).toBeNull();
    stop();
  }
});

it('must finish local cleanup and confirm offline revocation before admitting the next login', async () => {
  const { start, storage, device, session, controller } = desk();
  const { shift, stop } = await start();
  let release!: () => void;
  const clearing = new Promise<void>(resolve => { release = resolve; });
  const clear = storage.clearSecret;
  storage.clearSecret = async () => { await clearing; await clear(); };
  device.logout.mockRejectedValue(new Error('Offline'));
  onlineManager.setOnline(false);
  expect(shift.isCurrent()).toBe(false);
  expect(session.signal.aborted).toBe(true);
  const reboot = prepareNativeDuty(device);
  expect(device.logout).not.toHaveBeenCalled();
  release();
  await expect(reboot).rejects.toThrow('Shift cleanup pending');
  expect(controller.getSnapshot().phase).toBe('revocationPending');
  expect(await storage.readSecret()).toBeNull();
  expect(await storage.readRevocation()).toMatchObject({ sessionId: session.sessionId });
  stop();
  device.logout.mockResolvedValue(undefined);
  onlineManager.setOnline(true);
  await prepareNativeDuty(device);
  expect(device.logout).toHaveBeenLastCalledWith('front-office', session.sessionId);
  expect(await storage.readRevocation()).toBeNull();
  storage.clearCache = async () => { throw new Error('Locked'); };
  await expect(prepareNativeDuty(device)).rejects.toThrow('Shift cleanup pending');
});

it.each(['missing', 'committed'] as const)('recovers a %s parcel only for the original assignment with fresh authority', async state => {
  const first = desk();
  const active = await first.start();
  const send = vi.fn(async (_id: string) => { throw new Error('Lost acknowledgement'); });
  expect(await active.shift.submit(submission, send)).toEqual({ state: 'pending' });
  const operationId = send.mock.calls[0][0];
  const [slot] = await first.storage.readSlots();
  expect(slot).toContain(operationId);
  expect(slot).not.toContain(first.actor.sessionId);
  expect(slot).not.toContain(first.actor.grantId);
  await active.shift.lock();
  active.stop();
  await prepareNativeDuty(first.device);
  const other = desk(grant('reception', 'desk-a', '-b'), 'front-office', first);
  const relief = await other.start();
  expect(await relief.shift.recover()).toEqual([]);
  expect(other.lookup).not.toHaveBeenCalled();
  expect(await relief.shift.submit(submission, send)).toEqual({ state: 'denied' });
  await relief.shift.lock();
  relief.stop();
  const fresh = desk(grant(), 'front-office', first);
  fresh.lookup.mockResolvedValueOnce({ operationId, resultRef: submission.businessRef, state });
  const current = await fresh.start();
  expect(await current.shift.submit(submission, send)).toEqual({ state: 'pending' });
  const [receipt] = await current.shift.recover();
  expect(receipt.state).toBe(state === 'missing' ? 'revalidate' : 'committed');
  expect(fresh.session.revalidate).toHaveBeenCalledTimes(2);
  expect(fresh.lookup).toHaveBeenCalledWith(expect.objectContaining({ operationId }),
    expect.objectContaining({ sessionId: fresh.actor.sessionId }), current.shift.signal);
  expect(send).toHaveBeenCalledOnce();
  if (receipt.state === 'committed') expect(await receipt.acknowledge()).toBe(true);
  if (receipt.state === 'revalidate') {
    expect(await receipt.transferToCase()).toBe(false);
    expect(fresh.notify).toHaveBeenCalledWith(expect.stringContaining('Contact the pilot administrator'));
  }
  expect((await fresh.storage.readSlots())[0]).toBe(state === 'missing' ? slot : null);
  await current.shift.lock();
  current.stop();
});
