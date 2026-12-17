import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { operations, type Authority } from '@rmz/contracts';
import {
  bindTenantJournal, openBrowserJournal, type BrowserJournalOptions, type CommandName,
  type PendingReference, type Resolution,
} from '../src/browser-journal.ts';
import { createApiClient, type ApiTransport } from '../src/index.ts';
import { authority } from './fixtures.ts';

// Simulate the request/transaction ordering only. WebCrypto and the SDK are
// real. Browser-level persistence and concurrency are exercised in Chromium.
function browser() {
  const rows = new Map<string, Uint8Array>();
  const remove = vi.fn((slot: string) => rows.delete(slot));
  const open = vi.fn(() => {
    const request = {
      onsuccess: () => {},
      result: {
        close() {},
        transaction() {
          let aborted = false;
          const tx = {
            oncomplete: () => {},
            abort() { aborted = true; },
            objectStore: () => ({
              get(slot: string) {
                const read = { result: undefined as Uint8Array | undefined, onsuccess: () => {} };
                queueMicrotask(() => {
                  if (aborted) return;
                  read.result = rows.get(slot)?.slice();
                  read.onsuccess();
                  if (!aborted) tx.oncomplete();
                });
                return read;
              },
              add: (value: Uint8Array, slot: string) => rows.set(slot, value.slice()),
              delete: remove,
            }),
          };
          return tx;
        },
      },
    };
    queueMicrotask(() => request.onsuccess());
    return request;
  });
  vi.stubGlobal('window', { crypto, isSecureContext: true, indexedDB: { open } });
  return { rows, remove, open };
}

const operation = 'createServiceRequest';
const partnerAction = 'validateEventTicket';
const principal: Authority = {
  ...authority, role: 'tenant-admin',
  permissions: [operations[operation].permission, operations[partnerAction].permission],
};
const reference = () => crypto.randomUUID();
const key = (extractable = false, length = 256) =>
  crypto.subtle.generateKey({ name: 'AES-GCM', length }, extractable, ['encrypt', 'decrypt']);
const proof = (ref: PendingReference): Resolution =>
  ({ id: ref.id, operation: ref.operation, status: 'CONFIRMED' });

async function setup() {
  const db = browser();
  const lookup = vi.fn<BrowserJournalOptions['lookup']>(async ref => proof(ref));
  const authorize = vi.fn<BrowserJournalOptions['authorize']>(async () => true);
  const matches = vi.fn(() => true);
  const options = { api: { matches }, authority: principal, authorize, lookup,
    key: await key(), ttlMs: 3600_000, installationId: reference() };
  return { db, options, matches, authorize, lookup, journal: openBrowserJournal(options) };
}

describe('opt-in browser command recovery', () => {
  beforeEach(() => vi.spyOn(Date, 'now').mockReturnValue(2_000_000));
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keeps SSR and native SDK imports independent of browser storage and crypto', async () => {
    vi.resetModules();
    vi.stubGlobal('window', undefined);
    vi.stubGlobal('crypto', undefined);
    vi.stubGlobal('indexedDB', undefined);
    const sdk = await import('../src/index.ts');
    expect(sdk).not.toHaveProperty('openBrowserJournal');
    expect(typeof sdk.createApiClient).toBe('function');
    const browserOnly = await import('../src/browser-journal.ts');
    expect(() => browserOnly.openBrowserJournal({} as BrowserJournalOptions)).toThrow('unavailable');
  });

  it('requires a trusted scope, non-exportable AES-256-GCM key, secure storage and deployment callbacks', async () => {
    const { options, db } = await setup();
    for (const invalid of [
      { key: await key(true) }, { key: await key(false, 128) }, { key: {} },
      { ttlMs: 0 }, { installationId: 'shared' }, { authorize: undefined }, { lookup: undefined },
      { authority: { ...principal, role: 'bootstrap' } }, { api: { matches: () => false } },
    ]) {
      expect(() => openBrowserJournal({ ...options, ...invalid } as BrowserJournalOptions)).toThrow('unavailable');
    }
    vi.stubGlobal('window', { isSecureContext: false });
    expect(() => openBrowserJournal(options)).toThrow('unavailable');
    expect(db.open).not.toHaveBeenCalled();
  });

  it('A07 persists just one encrypted reference across a new session on the same grant', async () => {
    const { journal, db, options, lookup } = await setup();
    const id = await journal.portal.reserve(operation);
    const [[slot, sealed]] = [...db.rows];
    expect(slot).toMatch(/^[a-f0-9]{64}$/);
    const bytes = new TextDecoder().decode(sealed);
    for (const forbidden of [id, operation, ...Object.values(principal).map(String)]) {
      if (forbidden.length > 4) expect(bytes).not.toContain(forbidden);
    }
    journal.close();
    await expect(journal.pending()).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    const next = openBrowserJournal({ ...options, authority: { ...principal, sessionId: 'fresh-session' } });
    expect(await next.pending()).toEqual({ id, operation, createdAt: Date.now(),
      expiresAt: Date.now() + options.ttlMs, state: 'UNCONFIRMED' });
    await expect(next.portal.reserve(operation)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect(next.acknowledge(reference())).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' });
    expect(lookup).not.toHaveBeenCalled();
    await next.portal.acknowledge(id);
    expect(await next.pending()).toBeUndefined();
    expect(await next.review()).toBe('RESOLVED');
    expect(db.rows.size).toBe(0);
    await expect(next.acknowledge(id)).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' });
  });

  it('isolates every grant dimension and rejects tampering, corruption and key substitution', async () => {
    const { journal, db, options } = await setup();
    await journal.reserve(reference(), operation);
    const [[slot, sealed]] = [...db.rows];
    for (const field of ['principal', 'tenant', 'campus', 'role', 'resource', 'shiftId', 'grantId', 'grantVersion']) {
      const actor = { ...principal, [field]: field === 'grantVersion' ? 2 : 'different' };
      expect(await openBrowserJournal({ ...options, authority: actor }).pending()).toBeUndefined();
    }
    expect(await openBrowserJournal({ ...options, installationId: reference() }).pending()).toBeUndefined();
    const other = openBrowserJournal({ ...options, key: await key() });
    await expect(other.pending()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    sealed[15] ^= 1;
    await expect(journal.review()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    db.rows.set(slot, new Uint8Array(4));
    await expect(journal.pending()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(db.remove).not.toHaveBeenCalled();
  });

  it('never reserves bootstrap, reads, malformed references or unauthorized actions', async () => {
    const { journal, db, authorize } = await setup();
    for (const name of ['requestOtp', 'verifySignIn', 'getServiceRequest', '__proto__', 'notRegistered']) {
      await expect(journal.reserve(reference(), name as CommandName)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    }
    await expect(journal.reserve('contact@example.invalid', operation)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(journal.acknowledge('123456')).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(journal.reserve(reference(), 'createVisit')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    authorize.mockResolvedValueOnce(false);
    await expect(journal.reserve(reference(), operation)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(db.open).not.toHaveBeenCalled();
  });

  it('preserves unresolved, mismatched and expired work until durable case transfer', async () => {
    const { journal, options, lookup } = await setup();
    const id = await journal.portal.reserve(operation);
    lookup.mockResolvedValueOnce({ id, operation, status: 'PENDING' })
      .mockResolvedValueOnce({ id: reference(), operation, status: 'CONFIRMED' })
      .mockResolvedValueOnce({ id, operation: partnerAction, status: 'CONFIRMED' });
    for (let i = 0; i < 3; i++) expect(await journal.portal.review()).toBe('PENDING');
    vi.mocked(Date.now).mockReturnValue(Date.now() + options.ttlMs);
    expect((await journal.pending())?.state).toBe('EXPIRED');
    expect(await journal.review()).toBe('PENDING');
    await expect(journal.acknowledge(id)).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' });
    lookup.mockResolvedValueOnce({ id, operation, status: 'TRANSFERRED', caseId: '' });
    expect(await journal.review()).toBe('PENDING');
    lookup.mockResolvedValueOnce({ id, operation, status: 'TRANSFERRED', caseId: 'case-123' });
    expect(await journal.review()).toBe('RESOLVED');
  });

  it('requires fresh authorization after lookup, discards late replies and masks adapter details', async () => {
    const { journal, options, db, matches, lookup, authorize } = await setup();
    const id = await journal.portal.reserve(operation);
    lookup.mockRejectedValueOnce(new Error('private transport detail'));
    await expect(journal.review()).rejects.toThrow('temporarily unavailable');
    lookup.mockImplementationOnce(async ref => {
      authorize.mockResolvedValueOnce(false);
      return proof(ref);
    });
    await expect(journal.review()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    lookup.mockImplementationOnce(async (ref, signal) => {
      journal.close();
      expect(signal.aborted).toBe(true);
      return proof(ref);
    });
    await expect(journal.review()).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(db.remove).not.toHaveBeenCalled();
    const next = openBrowserJournal(options);
    expect((await next.pending())?.id).toBe(id);
    matches.mockReturnValue(false);
    await expect(next.pending()).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('keeps a concurrent tab’s new ciphertext if an old lookup finishes late', async () => {
    const { journal, options, lookup } = await setup();
    const second = openBrowserJournal(options);
    await journal.portal.reserve(operation);
    const newId = reference();
    lookup.mockImplementationOnce(async ref => {
      expect(await second.review()).toBe('RESOLVED');
      await second.reserve(newId, operation);
      return proof(ref);
    });
    await expect(journal.review()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect((await second.pending())?.id).toBe(newId);
  });

  it('A09 exposes only the exact partner reference and matches both operation and ID', async () => {
    const { journal, options } = await setup();
    const port = await journal.partner();
    const ref = { operation: partnerAction, id: reference() } as const;
    expect(port.pending).toBeUndefined();
    await port.reserve(ref);
    journal.close();
    const next = openBrowserJournal(options);
    const restored = await next.partner();
    expect(restored.pending).toEqual(ref);
    await expect(restored.resolve({ ...ref, operation: 'createPublication' })).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' });
    await restored.resolve(ref);
    expect(await next.pending()).toBeUndefined();
    await next.reserve(reference(), operation);
    await expect(next.partner()).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' });
    next.close();
    expect(() => restored.pending).toThrow('Sign in');
  });

  it.each([
    ['outlet', 'redeemFoodPickup'], ['organiser', 'validateEventTicket'],
  ] as const)('A09 restores %s scans by exact outcome and never treats a refusal as a handoff', async (role, operation) => {
    const { db, options, lookup } = await setup();
    const actor = { ...principal, role, permissions: [operations[operation].permission] };
    const first = openBrowserJournal({ ...options, authority: actor });
    const ref = { id: reference(), operation };
    const port = await first.partner();
    const foreign = operation === 'redeemFoodPickup' ? 'validateEventTicket' : 'redeemFoodPickup';
    await expect(port.reserve({ ...ref, operation: foreign })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await port.reserve(ref);
    first.close();
    const next = openBrowserJournal({ ...options, authority: { ...actor, sessionId: 'fresh' } });
    const bound = await next.partner();
    expect(bound.pending).toEqual(ref);
    expect(await bound.acknowledgeRefusal!({ ...ref, id: reference() })).toBe(false);
    expect(lookup).not.toHaveBeenCalled();
    for (const mismatch of [
      { ...ref, status: 'PENDING' }, { ...ref, status: 'CONFIRMED' },
      { ...ref, status: 'TRANSFERRED', caseId: 'case-a' },
      { ...ref, id: reference(), status: 'REJECTED' }, { ...ref, operation: foreign, status: 'REJECTED' },
    ] as const) {
      lookup.mockResolvedValueOnce(mismatch);
      expect(await bound.acknowledgeRefusal!(ref)).toBe(false);
    }
    for (const refused of [{ ...ref, status: 'REJECTED' }, { ...ref, status: 'TRANSFERRED', caseId: 'case-a' }] as const) {
      lookup.mockResolvedValueOnce(refused);
      await expect(bound.resolve(ref)).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' });
    }
    expect(db.remove).not.toHaveBeenCalled();
    lookup.mockResolvedValueOnce({ ...ref, status: 'REJECTED' });
    expect(await bound.acknowledgeRefusal!(ref)).toBe(true);
    const fresh = { ...ref, id: reference() };
    await bound.reserve(fresh);
    await bound.resolve(fresh);
    expect(await next.pending()).toBeUndefined();
    expect(db.remove).toHaveBeenCalledTimes(2);
    next.close();
  });

  it('clears a matching refusal on general review only before the reference expires', async () => {
    const { journal, lookup, options } = await setup();
    lookup.mockImplementation(async ref => ({ ...ref, status: 'REJECTED' }));
    await journal.portal.reserve(operation);
    expect(await journal.review()).toBe('RESOLVED');
    await journal.portal.reserve(operation);
    vi.mocked(Date.now).mockReturnValue(Date.now() + options.ttlMs);
    expect(await journal.review()).toBe('PENDING');
    expect((await journal.pending())?.state).toBe('EXPIRED');
  });

  it('A08 retains contradictory outcomes and releases only a verified terminal refusal', async () => {
    const { options, lookup } = await setup();
    const transport = vi.fn<ApiTransport>(async request => ({
      status: 403, headers: { 'x-correlation-id': request.headers['x-correlation-id'] },
    }));
    const api = createApiClient({ transport, authority: principal });
    const host = bindTenantJournal({ ...options, api });
    const input = operations.createServiceRequest.example.input;
    const send = async (idempotencyKey: string) => {
      await host.reserve(idempotencyKey, operation);
      return host.api.call(operation, input, { idempotencyKey });
    };
    const rejected = reference();
    lookup.mockResolvedValueOnce({ operation, id: rejected, status: 'REJECTED' });
    await expect(send(rejected)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await host.journal.pending()).toBeUndefined();
    const ambiguous = reference();
    await expect(send(ambiguous)).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' });
    expect((await host.journal.pending())?.id).toBe(ambiguous);
    expect(await host.journal.review()).toBe('RESOLVED');
    const success = reference();
    transport.mockImplementationOnce(async request => ({
      status: 200, headers: { 'x-correlation-id': request.headers['x-correlation-id'] },
      body: operations.createServiceRequest.example.output,
    }));
    lookup.mockResolvedValueOnce({ operation, id: success, status: 'REJECTED' });
    await expect(send(success)).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' });
    expect((await host.journal.pending())?.id).toBe(success);
    expect(transport).toHaveBeenCalledTimes(3);
    host.api.close();
  });

  it('A08 consumes one reserve permit and keeps uncertain responses for fresh-session review', async () => {
    const { options, lookup } = await setup();
    const transport = vi.fn<ApiTransport>(async request => ({
      status: 200, headers: { 'x-correlation-id': request.headers['x-correlation-id'] },
      body: operations.createServiceRequest.example.output,
    }));
    const api = createApiClient({ transport, authority: principal });
    const host = bindTenantJournal({ ...options, api });
    const input = operations.createServiceRequest.input.parse(operations.createServiceRequest.example.input);
    const idempotencyKey = reference();
    const call = () => host.api.call(operation, input, { idempotencyKey });
    await expect(call()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await host.reserve(idempotencyKey, operation);
    const once = call();
    await expect(call()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(once).resolves.toEqual(operations.createServiceRequest.example.output);
    expect(await host.journal.pending()).toBeUndefined();
    expect(transport).toHaveBeenCalledOnce();
    const nextId = reference();
    await host.reserve(nextId, operation);
    transport.mockRejectedValueOnce(new Error('lost acknowledgement'));
    await expect(host.api.call(operation, input, { idempotencyKey: nextId })).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' });
    host.api.close();
    const fresh = { ...principal, sessionId: 'fresh' };
    const freshApi = createApiClient({ transport, authority: fresh });
    const next = bindTenantJournal({ ...options, authority: fresh, api: freshApi });
    expect((await next.journal.pending())?.id).toBe(nextId);
    lookup.mockResolvedValueOnce({ id: nextId, operation, status: 'PENDING' });
    expect(await next.journal.review()).toBe('PENDING');
    await expect(next.api.call(operation, input, { idempotencyKey: nextId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await next.journal.review()).toBe('RESOLVED');
    expect(transport).toHaveBeenCalledTimes(2);
    next.api.close();
  });
});
