import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthError, grantVersionKey, type GrantBinding, type GrantRecord } from '../src/index.ts';
import { fixture, request } from './fixtures.ts';

const unavailable = new AuthError('UNAVAILABLE');
afterEach(() => { vi.useRealTimers(); });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(finish => { resolve = finish; });
  return { promise, resolve };
}

describe('PRD-42 · cache failover, cancellation and writer deadlines', () => {
  it('only rejects known-stale tokens from cache and uses the writer for every other case', async () => {
    const { token, current, verifier } = fixture();
    const writer = vi.fn(async () => current);
    const cache = vi.fn(async (_key: string): Promise<number | null> => 8);
    const authorize = verifier({ writer, cache });
    await expect(authorize(token, request)).rejects.toThrow('FORBIDDEN');
    expect(writer).not.toHaveBeenCalled();
    expect(cache.mock.calls[0][0]).toBe(grantVersionKey(current.authority));
    for (const value of [null, 6, 7, Infinity, 9.5]) {
      cache.mockResolvedValueOnce(value);
      await expect(authorize(token, request)).resolves.toEqual(current.authority);
    }
    cache.mockRejectedValueOnce(new Error('cache offline'));
    await expect(authorize(token, request)).resolves.toEqual(current.authority);
    expect(writer).toHaveBeenCalledTimes(6);
  });

  it('aborts a hung cache read, goes to the writer, then ignores the late cache reply', async () => {
    vi.useFakeTimers();
    const { token, current, verifier } = fixture();
    const cache = deferred<number>();
    const read = vi.fn((_key: string, _signal: AbortSignal) => cache.promise);
    const writer = vi.fn(async () => current);
    const authorize = verifier({ writer, cache: read, cacheTimeoutMs: 5, timeoutMs: 50 });
    const result = authorize(token, request);
    expect(writer).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5);
    expect(read.mock.calls[0][1].aborted).toBe(true);
    await expect(result).resolves.toEqual(current.authority);
    cache.resolve(8);
    current.grantActive = false;
    await expect(authorize(token, request)).rejects.toThrow('FORBIDDEN');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('enforces the remaining total budget when both transports stall, discards late success and recovers', async () => {
    vi.useFakeTimers();
    const { token, current, verifier } = fixture();
    const late = deferred<GrantRecord>();
    const writer = vi.fn((_binding: GrantBinding, _signal: AbortSignal) => late.promise);
    const cache = vi.fn(async (): Promise<number | null> => null)
      .mockImplementationOnce(() => new Promise(() => {}));
    const authorize = verifier({ writer, cache, cacheTimeoutMs: 10, timeoutMs: 50 });
    const result = expect(authorize(token, request)).rejects.toEqual(unavailable);
    await vi.advanceTimersByTimeAsync(49);
    expect(writer.mock.calls[0][1].aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await result;
    expect(writer.mock.calls[0][1].aborted).toBe(true);
    late.resolve(current);
    writer.mockResolvedValueOnce(current);
    await expect(authorize(token, request)).resolves.toEqual(current.authority);
    expect(writer).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('sanitises writer failures without falling back to prior results', async () => {
    const { token, current, verifier } = fixture();
    const writer = vi.fn(async () => current);
    const authorize = verifier({ cache: async () => 7, writer });
    await expect(authorize(token, request)).resolves.toEqual(current.authority);
    writer.mockRejectedValueOnce(new Error('private transport failure'));
    await expect(authorize(token, request)).rejects.toEqual(unavailable);
    writer.mockImplementationOnce(() => { throw new Error('private database failure'); });
    await expect(authorize(token, request)).rejects.toEqual(unavailable);
    await expect(authorize(token, request)).resolves.toEqual(current.authority);
    expect(writer).toHaveBeenCalledTimes(4);
  });

  it('honours caller cancellation before admission, during cache access and during the active writer call', async () => {
    const { token, current, verifier } = fixture();
    const writer = vi.fn(async () => current);
    const cache = vi.fn(() => new Promise<null>(() => {}));
    const authorize = verifier({ cache, writer });
    const controller = new AbortController();
    const context = { ...request, signal: controller.signal };
    const result = authorize(token, context);
    controller.abort();
    await expect(result).rejects.toEqual(unavailable);
    await expect(authorize(token, context)).rejects.toEqual(unavailable);
    expect(cache).toHaveBeenCalledTimes(1);
    expect(writer).not.toHaveBeenCalled();
    const next = new AbortController();
    const directly = verifier({ writer: async () => {
      next.abort();
      return current;
    } });
    await expect(directly(token, { ...request, signal: next.signal })).rejects.toEqual(unavailable);
  });

  it('rejects a token that expired in flight even when the writer returned a valid session', async () => {
    const { token, current, time, verifier } = fixture();
    const authorize = verifier({ writer: async binding => {
      expect(Object.isFrozen(binding)).toBe(true);
      time.current += 300_000;
      return current;
    } });
    await expect(authorize(token, request)).rejects.toThrow('UNAUTHENTICATED');
  });

  it('refuses invalid deadlines or a cache budget that would consume the entire request', () => {
    const { verifier } = fixture();
    for (const timeoutMs of [0, -1, 1.2, Number.MAX_SAFE_INTEGER, Infinity]) {
      expect(() => verifier({ timeoutMs })).toThrow(TypeError);
    }
    expect(() => verifier({ timeoutMs: 10, cacheTimeoutMs: 10 })).toThrow(TypeError);
  });
});
