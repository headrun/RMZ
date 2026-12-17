import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { operations, type Authority } from '@rmz/contracts';
import type { PilotContext } from '../../client/context.ts';
import { staffSlots, type StaffCommand } from '../../staff/contracts.ts';
import { createStaffAccess } from './staff-api.ts';

const storage = vi.hoisted(() => new Map<string, Uint8Array>());
const install = vi.hoisted(() => vi.fn());
vi.mock('../../client/recovery.ts', () => ({ recoveryKey: install, journalTtlMs: 86_400_000 }));
// Exercise real WebCrypto. Browser storage transaction semantics are covered by
// the SDK suite. Reuse a sealed record across independent session instances.
vi.mock('../../../../packages/api-clients/src/journal-store.ts', () => ({
  referenceStore: () => ({
    read: async (key: string) => storage.get(key)?.slice(),
    reserve: async (key: string, bytes: Uint8Array) => {
      if (storage.has(key)) throw new Error('Occupied');
      storage.set(key, bytes.slice());
    },
    remove: async (key: string, bytes: Uint8Array) => {
      expect(storage.get(key)).toEqual(bytes);
      storage.delete(key);
    },
  }),
}));

const path = '/_auth/admin/staff';
const grant = (sessionId: string): Authority => ({
  role: 'site-admin', tenant: 'headrun', resource: 'headrun', campus: 'headrun-pilot', sessionId,
  principal: 'pilot-administrator', grantId: 'pilot-site-admin-headrun', grantVersion: 1,
  permissions: [operations.assignOperatorDuty.permission, operations.getIdentitySession.permission],
});
function context(): PilotContext {
  const sessionId = crypto.randomUUID();
  return { portal: 'admin', mfaVerified: true, sessionId, authorities: [grant(sessionId)],
    staffEnabled: true, expiresAt: new Date(Date.now() + 600_000).toISOString() };
}
const slot = staffSlots[0];
const employmentId = crypto.randomUUID();
const member = { employmentId, displayName: 'Employee ' + employmentId.slice(0, 8).toUpperCase() };
const roster = { slots: [{ ...slot, revision: 7 }], members: [member] };
const command: StaffCommand = {
  slotId: slot.slotId, employmentId: member.employmentId, expectedRevision: 7, operationId: crypto.randomUUID(),
  action: 'ASSIGN', totp: '00421111', startsAt: '2026-12-16T08:00:00.000Z', endsAt: '2026-12-16T16:00:00.000Z',
};
const receipt = { ok: true, action: command.action, slotId: command.slotId, operationId: command.operationId, revision: 8 };
const signal = () => new AbortController().signal;
const api = (actor = context(), lifetime = signal()) => createStaffAccess(actor, 'host-csrf', lifetime, () => {})!;
const wire = vi.fn<typeof fetch>();

beforeEach(async () => {
  install.mockResolvedValue({ installationId: crypto.randomUUID(),
    key: await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']) });
  vi.stubGlobal('window', { indexedDB: {} });
  vi.stubGlobal('fetch', wire);
});
afterEach(() => {
  vi.unstubAllGlobals();
  wire.mockReset();
  install.mockReset();
  storage.clear();
});

describe('Independent duty transport', () => {
  it('exposes no staff methods outside the enabled, MFA-verified site grant', () => {
    const actor = context();
    const [admin] = actor.authorities;
    for (const delta of [{ portal: 'tenant' }, { staffEnabled: undefined }, { mfaVerified: false },
      { authorities: [] }, { authorities: [admin, admin] }]) expect(api({ ...actor, ...delta })).toBeUndefined();
    for (const delta of [{ tenant: 'other' }, { campus: 'other' }, { role: 'reception' }, { principal: 'pilot-employee' },
      { resource: 'other' }, { shiftId: 'site' }, { grantId: 'other' }, { grantVersion: 2 }, { sessionId: 'old' }, { permissions: [] }]) {
      expect(api({ ...actor, authorities: [{ ...admin, ...delta }] })).toBeUndefined();
    }
    expect(wire).not.toHaveBeenCalled();
  });

  it('binds each private read and write to current headers and rejects untrusted station and identity data', async () => {
    const actor = context();
    const access = api(actor);
    wire.mockResolvedValueOnce(Response.json(roster)).mockResolvedValueOnce(Response.json(receipt));
    expect((await access.open(signal())).roster).toEqual(roster);
    await expect(access.change(command, signal())).resolves.toEqual(receipt);
    expect(storage.size).toBe(0);
    for (const [url, request] of wire.mock.calls) {
      expect(url).toBe(path);
      expect(request).toMatchObject({ credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        headers: { 'x-rmz-session-id': actor.sessionId, 'x-rmz-grant-id': actor.authorities[0].grantId, 'x-csrf-token': 'host-csrf' } });
    }
    expect(JSON.parse(String(wire.mock.calls[1][1]?.body))).toEqual(command);
    for (const invalid of [
      { slots: [{ ...roster.slots[0], role: 'site-admin' }] }, { slots: [...roster.slots, ...roster.slots] },
      { members: [{ ...member, displayName: 'name@example.invalid' }] }, { members: [member, member] },
      { members: [{ employmentId: 'f1234567-5f39-4673-a961-89e573020d0f', displayName: 'Employee 01234567' }] },
    ]) {
      wire.mockResolvedValueOnce(Response.json({ ...roster, ...invalid }));
      await expect(access.open(signal())).rejects.toBeDefined();
    }
    await expect(access.change({ ...command, slotId: 'other-tenant' }, signal())).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(wire).toHaveBeenCalledTimes(7);
  });

  it('withholds dispatch if secure recovery is unavailable', async () => {
    install.mockRejectedValueOnce(new Error('No browser storage'));
    await expect(api().change(command, signal())).rejects.toBeDefined();
    expect(wire).not.toHaveBeenCalled();
  });

  it.each([400, 401, 403, 409, 429])('does not leave a pending grant after a definitive %d refusal', async code => {
    wire.mockResolvedValueOnce(Response.json({ ok: false }, { status: code }));
    await expect(api().change(command, signal())).rejects.toMatchObject({ status: code });
    expect(storage.size).toBe(0);
    expect(wire).toHaveBeenCalledOnce();
  });

  it('recovers a lost acknowledgement on a new session without replaying the code, including a missing or mismatched receipt', async () => {
    wire.mockRejectedValueOnce(new Error('Disconnected'));
    await expect(api().change(command, signal())).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME', correlationId: command.operationId });
    expect(storage.size).toBe(1);
    const [[address, sealed]] = [...storage];
    expect(address).toMatch(/^[a-f0-9]{64}$/);
    const bytes = new TextDecoder().decode(sealed);
    for (const value of [command.slotId, command.operationId, command.totp, member.employmentId]) expect(bytes).not.toContain(value);
    const next = context();
    const access = api(next);
    await expect(access.change({ ...command, operationId: crypto.randomUUID() }, signal())).rejects.toBeDefined();
    for (const reply of [Response.json({}, { status: 404 }), Response.json({ ...receipt, revision: 10 }),
      Response.json({ ...receipt, action: 'REVOKE' }), Response.json({ ...receipt, operationId: crypto.randomUUID() })]) {
      wire.mockResolvedValueOnce(reply);
      await expect(access.open(signal())).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' });
      expect(storage.size).toBe(1);
    }
    wire.mockResolvedValueOnce(Response.json(receipt)).mockResolvedValueOnce(Response.json(roster));
    expect((await access.open(signal())).recovered).toEqual(receipt);
    expect(storage.size).toBe(0);
    expect(wire.mock.calls.filter(([, request]) => request?.method === 'POST')).toHaveLength(1);
    for (const [url, request] of wire.mock.calls.slice(1, -1)) {
      expect(url).toBe(path + '/' + command.operationId);
      expect(request).toMatchObject({ method: 'GET', headers: { 'x-rmz-session-id': next.sessionId } });
      expect(request?.body).toBeUndefined();
    }
  });

  it('drops responses from a retired workspace and retains the sealed reference until fresh authority', async () => {
    const view = new AbortController();
    wire.mockImplementationOnce(async () => {
      view.abort();
      return Response.json(receipt);
    });
    await expect(api().change(command, view.signal)).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' });
    expect(storage.size).toBe(1);
    const previous = api(context(), view.signal);
    await expect(previous.open(signal())).rejects.toBeDefined();
    expect(wire).toHaveBeenCalledOnce();
  });
});
