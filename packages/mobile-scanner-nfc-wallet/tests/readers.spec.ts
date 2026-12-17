import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Authority, Input } from '@rmz/contracts';
import { createReceptionReader, createSecurityReader, type NativeReader, type ReaderBinding, type ReaderDuty } from '../src/index.ts';

const now = Date.parse('2026-12-15T10:30:00Z');
const blocked = 'Reader unavailable. Request a fresh scan.';
const sample = () => ({
  observedAt: Date.now(), expiresAt: Date.now() + 2_000,
  observation: { readerId: 'reader-a', scanId: 'scan-a', presentationRef: 'opaque-a' },
});
type Frame = ReturnType<typeof sample>;
function deferred() {
  let complete!: (frame: Frame | null) => void;
  const result = new Promise<Frame | null>(resolve => { complete = resolve; });
  return { complete, result };
}

function setup(role = 'guard', kind: NativeReader['kind'] = 'QR') {
  const shift = new AbortController();
  const hardware = new AbortController();
  const authority: Authority = {
    principal: 'operator-a', role, tenant: 'tenant-a', campus: 'campus-a', resource: 'reader-a',
    sessionId: 'session-a', shiftId: 'shift-a', grantId: 'grant-a', grantVersion: 1,
    permissions: ['access-and-safety.validateCampusPass'],
  };
  const duty: ReaderDuty = { authority, signal: shift.signal, expiresAt: now + 60_000 };
  const capture = vi.fn<NativeReader['capture']>(async () => sample());
  const source: NativeReader = {
    kind, readerId: 'reader-a', tenant: 'tenant-a', campus: 'campus-a', capture,
    availability: () => ({ granted: true, signal: hardware.signal }),
  };
  const binding: ReaderBinding = { timeoutMs: 10_000, source, currentDuty: () => duty };
  const { scanPass, stop } = createSecurityReader(binding);
  const scan = () => scanPass('reader-a', shift.signal);
  return { authority, binding, duty, source, shift, hardware, scan, stop, scanPass, capture };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
});
afterEach(() => {
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

describe('PRD 05/10 · W-13 reception and W-14 gate', () => {
  it.each(['QR', 'NFC'] as const)('projects only the typed observation from %s, stopping the source', async kind => {
    const guard = setup('guard', kind);
    const scanPass: (id: string, signal: AbortSignal) => Promise<Input<'validateCampusPass'>> = guard.scanPass;
    expect(await scanPass('reader-a', guard.shift.signal)).toEqual(sample().observation);
    expect(guard.capture.mock.calls[0][0].aborted).toBe(true);
    const desk = setup('reception', kind);
    const { scanVisitor }: {
      scanVisitor(signal: AbortSignal): Promise<Input<'validateCampusPass'> | null>;
    } = createReceptionReader(desk.binding);
    expect(await scanVisitor(desk.shift.signal)).toEqual(sample().observation);
    await expect(desk.scan()).rejects.toThrow(blocked);
    await expect(createReceptionReader(guard.binding).scanVisitor(guard.shift.signal)).rejects.toThrow(blocked);
    expect(guard.capture).toHaveBeenCalledTimes(1);
    expect(desk.capture).toHaveBeenCalledTimes(1);
  });

  it('never asks the device for unavailable, ungranted, expired or mismatched work', async () => {
    const { scan, scanPass, shift, source, duty, authority, capture } = setup();
    await expect(scanPass('reader-b', shift.signal)).rejects.toThrow(blocked);
    await expect(scanPass('reader-a', new AbortController().signal)).rejects.toThrow(blocked);
    const availability = source.availability;
    source.availability = () => null;
    await expect(scan()).rejects.toThrow(blocked);
    source.availability = () => ({ granted: false, signal: new AbortController().signal });
    await expect(scan()).rejects.toThrow(blocked);
    source.availability = availability;
    duty.expiresAt = now;
    await expect(scan()).rejects.toThrow(blocked);
    duty.expiresAt = now + 1_000;
    authority.permissions = [];
    await expect(scan()).rejects.toThrow(blocked);
    expect(capture).not.toHaveBeenCalled();
  });

  it.each(['principal', 'tenant', 'campus', 'resource', 'role', 'sessionId', 'shiftId', 'grantId'] as const)(
    'discards pending frames on a change of %s, even if the source missed the abort', async field => {
      const { capture, scan, authority } = setup();
      const read = deferred();
      capture.mockReturnValueOnce(read.result);
      const pending = scan();
      authority[field] = 'other';
      read.complete(sample());
      await expect(pending).rejects.toThrow(blocked);
    });

  it.each(['grant', 'generation', 'permission', 'source', 'lease', 'access'] as const)(
    'rechecks %s before returning an observation', async change => {
      const { authority, duty, source, scan } = setup();
      const pending = scan();
      if (change === 'grant') authority.grantVersion++;
      if (change === 'generation') duty.signal = new AbortController().signal;
      if (change === 'permission') authority.permissions.length = 0;
      if (change === 'source') source.kind = 'NFC';
      if (change === 'lease') source.availability = () => ({ granted: true, signal: new AbortController().signal });
      if (change === 'access') source.availability = () => null;
      await expect(pending).rejects.toThrow(blocked);
    });

  it.each(['lock', 'disconnect', 'stop', 'expiry', 'deadline'] as const)(
    '%s interrupts even a stalled native read and rejects late replies', async event => {
      const { capture, duty, scan, stop, shift, hardware } = setup();
      const read = deferred();
      capture.mockReturnValueOnce(read.result);
      if (event === 'expiry') duty.expiresAt = now + 500;
      const result = expect(scan()).rejects.toThrow(blocked);
      if (event === 'lock') shift.abort();
      if (event === 'disconnect') hardware.abort();
      if (event === 'stop') stop();
      if (event === 'expiry') await vi.advanceTimersByTimeAsync(500);
      if (event === 'deadline') await vi.advanceTimersByTimeAsync(10_000);
      await result;
      expect(capture.mock.calls[0][0].aborted).toBe(true);
      read.complete(sample());
      expect(capture).toHaveBeenCalledTimes(1);
    });

  it('keeps a late reception result away from an incoming shift and rejects concurrent scans', async () => {
    const { binding, shift, capture, duty, authority } = setup('reception');
    const reader = createReceptionReader(binding);
    const read = deferred();
    capture.mockReturnValueOnce(read.result);
    const outgoing = reader.scanVisitor(shift.signal);
    await expect(reader.scanVisitor(shift.signal)).rejects.toThrow(blocked);
    expect(capture).toHaveBeenCalledTimes(1);
    shift.abort();
    await expect(outgoing).rejects.toThrow(blocked);
    const incoming = new AbortController();
    duty.signal = incoming.signal;
    Object.assign(authority, { principal: 'incoming', sessionId: 'session-b', shiftId: 'shift-b' });
    const fresh = deferred();
    capture.mockReturnValueOnce(fresh.result);
    const current = reader.scanVisitor(incoming.signal);
    read.complete(sample());
    fresh.complete({ ...sample(), observation: { ...sample().observation, scanId: 'scan-b', presentationRef: 'opaque-b' } });
    expect(await current).toEqual({ readerId: 'reader-a', scanId: 'scan-b', presentationRef: 'opaque-b' });
  });

  it('rejects duplicate scan IDs even when the native callback changes the reference', async () => {
    const { scan, capture } = setup();
    await scan();
    capture.mockResolvedValueOnce({ ...sample(), observation: { ...sample().observation, presentationRef: 'opaque-b' } });
    await expect(scan()).rejects.toThrow(blocked);
    capture.mockResolvedValueOnce({ ...sample(), observation: { ...sample().observation, scanId: 'scan-b' } });
    await expect(scan()).resolves.toMatchObject({ scanId: 'scan-b' });
  });

  it('rejects a stale, expired, malformed or wrong-reader frame without exposing native details', async () => {
    const { scan, capture } = setup();
    const observation = sample().observation;
    for (const frame of [
      null, { ...sample(), observedAt: now - 1 }, { ...sample(), observedAt: now + 1 },
      { ...sample(), expiresAt: now }, { ...sample(), expiresAt: Number.NaN },
      { ...sample(), observation: { ...observation, readerId: 'reader-b' } },
      { ...sample(), observation: { ...observation, scanId: observation.presentationRef } },
      { ...sample(), observation: { ...observation, presentationRef: 'not an opaque id' } },
      { ...sample(), observation: { ...observation, extra: 'private' } },
    ]) {
      capture.mockResolvedValueOnce(frame);
      await expect(scan()).rejects.toEqual(new Error(blocked));
    }
    capture.mockRejectedValueOnce(new Error('private native details'));
    await expect(scan()).rejects.toEqual(new Error(blocked));
  });
});

it.each(['tenant', 'campus', 'resource'] as const)('rejects a duty outside the installed %s before capture', async key => {
  const { authority, capture, scan } = setup();
  authority[key] = 'outside';
  await expect(scan()).rejects.toThrow(blocked);
  expect(capture).not.toHaveBeenCalled();
});

it('checks the deadline after a blocked event loop and rejects a clock rollback', async () => {
  const { scan } = setup();
  const expired = scan();
  vi.setSystemTime(now + 10_000);
  await expect(expired).rejects.toThrow(blocked);
  const future = scan();
  vi.setSystemTime(now);
  await expect(future).rejects.toThrow(blocked);
});

it('rejects an unavailable duty and invalid capture configuration before opening hardware', async () => {
  const { binding, capture, shift } = setup();
  const noDuty = createSecurityReader({ ...binding, currentDuty: () => null });
  await expect(noDuty.scanPass('reader-a', shift.signal)).rejects.toThrow(blocked);
  for (const timeoutMs of [0, Number.NaN, 2_147_483_648]) {
    const reader = createSecurityReader({ ...binding, timeoutMs });
    await expect(reader.scanPass('reader-a', shift.signal)).rejects.toThrow(blocked);
  }
  expect(capture).not.toHaveBeenCalled();
});

it('refuses a cancelled shift, unknown permission state or unsupported display source before capture', async () => {
  const { binding, source, scan, shift, capture } = setup();
  const availability = source.availability;
  source.availability = () => ({ granted: true, signal: AbortSignal.abort() });
  await expect(scan()).rejects.toThrow(blocked);
  source.availability = availability;
  Object.assign(source, { kind: 'WALLET' });
  await expect(createSecurityReader(binding).scanPass('reader-a', shift.signal)).rejects.toThrow(blocked);
  source.kind = 'QR';
  shift.abort();
  await expect(scan()).rejects.toThrow(blocked);
  expect(capture).not.toHaveBeenCalled();
});
