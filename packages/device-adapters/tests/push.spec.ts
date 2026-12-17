import { describe, expect, it, vi } from 'vitest';
import type { Output } from '@rmz/contracts';
import { connectPushSource, type PushOptions, type PushOwner } from '../src/index.ts';

type Resolution = Output<'resolveNotificationHint'>;
const start = Date.parse('2026-12-17T05:00:00Z');
const visit: Resolution = { id: 'arrival-1', version: 3, target: 'VISIT', targetId: 'visit-1' };
const hint = { hintId: 'opaque-1' };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(fulfil => { resolve = fulfil; });
  return { promise, resolve };
}

function fixture(operational = false) {
  const lease = new AbortController();
  const accepts = vi.fn(() => true);
  const owner: PushOwner = {
    app: operational ? 'front-office' : 'employee', platform: 'IOS', generation: 4,
    signal: lease.signal, isCurrent: () => true, acceptsHint: operational ? accepts : undefined,
    binding: { id: 'binding-1', state: 'ACTIVE', version: 1, expiresAt: new Date(start + 60_000).toISOString() },
    authority: {
      tenant: 'tenant-A', campus: 'campus-A', resource: 'tower-A', principal: 'principal-A',
      grantId: 'grant-A', grantVersion: 1, sessionId: 'session-A',
      role: operational ? 'reception' : 'employee', shiftId: operational ? 'duty-1' : undefined,
      permissions: ['notifications.resolveNotificationHint'],
    },
  };
  const state: { owner: PushOwner | null; now: number } = { owner, now: start };
  const detach = vi.fn();
  const subscribe = vi.fn(() => detach);
  const read = vi.fn<PushOptions['read']>().mockResolvedValue(visit);
  const allow = vi.fn<PushOptions['authorizeTarget']>().mockResolvedValue(true);
  const notify = vi.fn<PushOptions['onTarget']>();
  let receive: Parameters<PushOptions['source']['subscribe']>[0] | undefined;
  const options: PushOptions = {
    source: {
      app: owner.app, platform: owner.platform,
      subscribe(listener) { receive = listener; return subscribe(); },
    },
    current: () => state.owner, read, authorizeTarget: allow, onTarget: notify, now: () => state.now,
  };
  return {
    options, connect: () => connectPushSource(options), accepts, lease, read, allow, notify,
    emit: (payload: unknown = hint) => receive?.(payload), subscribe, detach, owner, state,
  };
}

describe('PRD-37 • scoped push hints', () => {
  it('W-03/W-13 resolves one Employee host arrival through the current binding with no preview', async () => {
    const f = fixture();
    const connection = f.connect();
    await Promise.all([f.emit(), f.emit()]);
    await f.emit();
    expect(f.read).toHaveBeenCalledExactlyOnceWith('resolveNotificationHint',
      { id: hint.hintId, bindingId: 'binding-1' }, expect.any(AbortSignal));
    expect(f.allow).toHaveBeenCalledWith({ target: 'VISIT', targetId: visit.targetId }, expect.any(AbortSignal));
    expect(f.notify).toHaveBeenCalledExactlyOnceWith({ target: 'VISIT', targetId: visit.targetId });
    expect(connection.stop()).toBe(true);
    connection.stop();
    expect(f.detach).toHaveBeenCalledTimes(1);
    await f.emit({ hintId: 'late' });
    expect(f.read).toHaveBeenCalledTimes(1);
  });

  it('uses only one plain opaque ID and rejects previews, routes, forged scope and accessor fields', async () => {
    const f = fixture();
    f.connect();
    const getter = vi.fn(() => hint.hintId);
    for (const data of [null, 1, [], {}, { hintId: '../path' }, { hintId: ['other'] },
      { ...hint, title: 'private' }, { ...hint, bindingId: 'forged' }, { ...hint, url: '/private' },
      Object.create(hint), Object.defineProperty({}, 'hintId', { get: getter })]) await f.emit(data);
    expect(getter).not.toHaveBeenCalled();
    expect(f.read).not.toHaveBeenCalled();
    expect(f.notify).not.toHaveBeenCalled();
  });

  it('W-13 checks a verified shift hint using message versions and rejects delivery after an operator change', async () => {
    const f = fixture(true);
    f.connect();
    await f.emit();
    expect(f.accepts).toHaveBeenCalledWith({
      principal: 'principal-A', role: 'reception', resource: 'tower-A', tenant: 'tenant-A', campus: 'campus-A',
      bindingId: 'binding-1', operation: 'notifications.resolveNotificationHint', version: 3,
      shiftId: 'duty-1', app: 'front-office',
    }, -1);
    f.accepts.mockReturnValue(false);
    f.read.mockResolvedValue({ ...visit, version: 4 });
    await f.emit({ hintId: 'denied' });
    expect(f.allow).toHaveBeenCalledTimes(1);
    expect(f.notify).toHaveBeenCalledTimes(1);
  });

  it('orders by server message version, discarding late domain results and preserving other messages', async () => {
    const f = fixture();
    f.connect();
    const pending = deferred<boolean>();
    const entered = deferred<void>();
    f.allow.mockImplementationOnce(() => { entered.resolve(); return pending.promise; });
    const first = f.emit();
    await entered.promise;
    f.read.mockResolvedValueOnce({ ...visit, version: 5 });
    await f.emit({ hintId: 'new' });
    pending.resolve(true);
    await first;
    await f.emit({ hintId: 'older' });
    f.read.mockResolvedValueOnce({ ...visit, version: 5 });
    await f.emit({ hintId: 'same-version' });
    f.read.mockResolvedValueOnce({ ...visit, id: 'parcel-1', target: 'PARCEL', targetId: 'box-1', version: 1 });
    await f.emit({ hintId: 'another-message' });
    expect(f.notify.mock.calls).toEqual([[{ target: 'VISIT', targetId: 'visit-1' }],
      [{ target: 'PARCEL', targetId: 'box-1' }]]);
  });

  it('suppresses hook denials, malformed server data, denied targets and private errors', async () => {
    const f = fixture();
    f.connect();
    f.read.mockRejectedValueOnce(new Error('private')).mockResolvedValueOnce({ ...visit, targetId: '/forged' });
    await f.emit();
    await f.emit({ hintId: 'invalid' });
    f.allow.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('private'));
    await f.emit({ hintId: 'forbidden' });
    f.read.mockResolvedValueOnce({ ...visit, version: 4 });
    await f.emit({ hintId: 'offline' });
    expect(f.allow).toHaveBeenCalledTimes(2);
    expect(f.notify).not.toHaveBeenCalled();
  });

  it('never subscribes with locked, revoked, expired, unassigned or mismatched ownership', () => {
    const f = fixture(true);
    for (const change of [
      null, { isCurrent: () => false }, { acceptsHint: undefined }, { platform: 'ANDROID' as const },
      { binding: { ...f.owner.binding, state: 'REVOKED' as const } },
      { authority: { ...f.owner.authority, permissions: [] } },
      { authority: { ...f.owner.authority, shiftId: undefined } },
    ]) {
      f.state.owner = change && { ...f.owner, ...change };
      f.connect();
    }
    f.state.owner = f.owner;
    f.state.now += 60_000;
    f.connect();
    expect(f.subscribe).not.toHaveBeenCalled();
  });

  it.each(['principal', 'tenant', 'campus', 'resource', 'role', 'sessionId', 'grantId', 'grantVersion', 'shiftId'])
  ('PRD-42 discards late resolution after a %s change and never follows an old callback', async field => {
    const f = fixture(true);
    f.connect();
    const pending = deferred<Resolution>();
    f.read.mockReturnValueOnce(pending.promise);
    const first = f.emit();
    f.owner.authority = { ...f.owner.authority, [field]: field === 'grantVersion' ? 3 : 'other' };
    pending.resolve(visit);
    await first;
    await f.emit({ hintId: 'later' });
    expect(f.detach).toHaveBeenCalledTimes(1);
    expect(f.read).toHaveBeenCalledTimes(1);
    expect(f.allow).not.toHaveBeenCalled();
  });

  it.each(['binding', 'generation', 'signal', 'expiry', 'locked', 'aborted'])
  ('W-13 suppresses an outstanding target lookup after %s changes', async change => {
    const f = fixture(true);
    f.connect();
    const pending = deferred<boolean>();
    const entered = deferred<AbortSignal>();
    f.allow.mockImplementationOnce((_target, signal) => { entered.resolve(signal); return pending.promise; });
    const first = f.emit();
    const signal = await entered.promise;
    if (change === 'binding') f.owner.binding = { ...f.owner.binding, version: 2 };
    if (change === 'generation') f.owner.generation++;
    if (change === 'signal') f.owner.signal = new AbortController().signal;
    if (change === 'expiry') f.state.now += 60_000;
    if (change === 'locked') f.state.owner = null;
    if (change === 'aborted') {
      f.lease.abort();
      expect(signal.aborted).toBe(true);
      expect(f.detach).toHaveBeenCalledTimes(1);
    }
    pending.resolve(true);
    await first;
    expect(signal.aborted).toBe(true);
    expect(f.notify).not.toHaveBeenCalled();
  });

  it('reports failed native removal and blocks even a misbehaving listener', async () => {
    const f = fixture(true);
    f.detach.mockImplementation(() => { throw new Error('private'); });
    const connection = f.connect();
    expect(connection.stop()).toBe(false);
    await f.emit();
    expect(f.read).not.toHaveBeenCalled();
  });

  it('ends the native callback immediately on idle lock even if the original read ignores abort', async () => {
    const f = fixture(true);
    const stalled = deferred<Resolution>();
    f.read.mockReturnValueOnce(stalled.promise);
    f.connect();
    const pending = f.emit();
    f.lease.abort();
    await pending;
    expect(f.read.mock.calls[0][2].aborted).toBe(true);
    stalled.resolve(visit);
    await Promise.resolve();
    expect(f.allow).not.toHaveBeenCalled();
    expect(f.notify).not.toHaveBeenCalled();
  });

  it('rechecks active shift acceptance after the target read', async () => {
    const f = fixture(true);
    f.accepts.mockReturnValueOnce(true).mockReturnValue(false);
    f.connect();
    await f.emit();
    expect(f.allow).toHaveBeenCalledTimes(1);
    expect(f.notify).not.toHaveBeenCalled();
  });
});
