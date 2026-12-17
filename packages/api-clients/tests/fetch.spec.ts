import { expect, it, vi } from 'vitest';
import { operations } from '@rmz/contracts';
import { createApiClient, createFetchTransport } from '../src/index.ts';
import { authority, bootstrap, command, correlationId, headers, idempotencyKey, listing } from './fixtures.ts';

const origin = 'https://synthetic.invalid';
const otp = operations.requestOtp;
const proof = otp.input.parse(otp.example.input);

it('rejects an absolute target before the adapter can expose credentials', async () => {
  const send = vi.fn<typeof globalThis.fetch>();
  const accessToken = vi.fn(async () => 'synthetic-token');
  const transport = createFetchTransport({ mode: 'bearer', origin, accessToken, send });
  await expect(transport({
    method: 'GET', path: 'https://elsewhere.invalid/', headers: {},
    bootstrap: false, signal: new AbortController().signal,
  })).rejects.toThrow('Invalid request.');
  expect(accessToken).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it('limits browser requests to same-origin cookies, with CSRF on every command including bootstrap', async () => {
  const send = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json(otp.example.output, { headers }))
    .mockResolvedValueOnce(Response.json(command.output, { headers }))
    .mockResolvedValueOnce(Response.json(listing.output, { headers }))
    .mockResolvedValueOnce(new Response(null, { status: 304, headers }));
  const csrfToken = vi.fn(async () => 'synthetic-csrf');
  const browser = () => createFetchTransport({ mode: 'browser', csrfToken, send });
  const login = createApiClient({ bootstrap, correlationId, transport: browser() });
  await login.call('requestOtp', proof, { idempotencyKey });
  login.close();
  const api = createApiClient({ authority, correlationId, transport: browser() });
  await api.call('checkInVisitor', command.input, { idempotencyKey });
  const previous = await api.call('listExpectedVisitors', listing.input);
  await expect(api.call('listExpectedVisitors', listing.input, { previous })).resolves.toBe(previous);
  expect(csrfToken).toHaveBeenCalledTimes(2);
  for (const [url, init] of send.mock.calls) {
    expect(url).toMatch(/^\/api\/v1\//);
    expect(init).toMatchObject({
      credentials: 'same-origin', mode: 'same-origin', redirect: 'error',
      cache: 'no-store', referrerPolicy: 'no-referrer',
    });
    const outgoing = new Headers(init?.headers);
    expect(outgoing.get('x-csrf-token')).toBe(init?.method === 'POST' ? 'synthetic-csrf' : null);
    expect(outgoing.has('authorization')).toBe(false);
    expect(outgoing.has('cookie')).toBe(false);
  }
  expect(new Headers(send.mock.calls[3][1]?.headers).get('if-none-match')).toBe(headers.etag);
});

it('confines bearer credentials to the configured secure origin, never sending them at bootstrap', async () => {
  const send = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json(otp.example.output, { headers }))
    .mockResolvedValueOnce(Response.json(listing.output, { headers }));
  const accessToken = vi.fn(async () => 'synthetic-token');
  const bearer = () => createFetchTransport({ mode: 'bearer', origin, send, accessToken });
  const login = createApiClient({ bootstrap, correlationId, transport: bearer() });
  await login.call('requestOtp', proof, { idempotencyKey });
  login.close();
  const api = createApiClient({ authority, correlationId, transport: bearer() });
  await api.call('listExpectedVisitors', listing.input);
  expect(accessToken).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0]).toBe(origin + '/api/v1/auth/otp/request');
  expect(new Headers(send.mock.calls[0][1]?.headers).has('authorization')).toBe(false);
  const [url, init] = send.mock.calls[1];
  expect(String(url).startsWith(origin + '/api/v1/')).toBe(true);
  expect(init).toMatchObject({ credentials: 'omit', redirect: 'error' });
  expect(new Headers(init?.headers).get('authorization')).toBe('Bearer synthetic-token');
  for (const invalid of ['http://unsafe.invalid', origin + '/other', origin + '?query', 'https://user@synthetic.invalid']) {
    expect(() => createFetchTransport({ mode: 'bearer', origin: invalid, send, accessToken })).toThrow();
  }
});

it('fails closed when credentials are absent or invalid, and handles cancellation while resolving them', async () => {
  const send = vi.fn<typeof globalThis.fetch>();
  for (const transport of [
    createFetchTransport({ mode: 'browser', send, csrfToken: async () => 'unsafe,duplicate' }),
    createFetchTransport({ mode: 'bearer', send, origin, accessToken: async () => undefined }),
    createFetchTransport({ mode: 'bearer', send, origin, accessToken: async () => 'unsafe\nbearer' }),
    createFetchTransport({ mode: 'bearer', send, origin, accessToken: async () => { throw new Error('sensitive'); } }),
  ]) {
    const api = createApiClient({ authority, transport, correlationId });
    await expect(api.call('checkInVisitor', command.input, { idempotencyKey }))
      .rejects.toMatchObject({ code: 'UNAUTHENTICATED', message: 'Sign in again.' });
    expect(api.matches(authority)).toBe(false);
  }
  const transport = createFetchTransport({ mode: 'bearer', send, origin, accessToken: async () => 'late' });
  const api = createApiClient({ authority, transport, correlationId });
  const read = api.call('listExpectedVisitors', listing.input);
  api.close();
  await expect(read).rejects.toMatchObject({ name: 'AbortError' });
  expect(send).not.toHaveBeenCalled();
});

it('never trusts an HTML response, gateway login screen, malformed JSON or a redirect as a success', async () => {
  const redirected = Response.json(listing.output, { headers });
  Object.defineProperty(redirected, 'redirected', { value: true });
  const send = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(redirected)
    .mockResolvedValueOnce(new Response('sensitive', { headers }))
    .mockResolvedValueOnce(new Response('sensitive', { headers: { ...headers, 'Content-Type': 'application/json' } }))
    .mockResolvedValueOnce(new Response('sensitive', { status: 401, headers }));
  const transport = createFetchTransport({ mode: 'browser', send, csrfToken: async () => 'challenge' });
  const api = createApiClient({ authority, transport, correlationId });
  const read = () => api.call('listExpectedVisitors', listing.input);
  await expect(read()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  await expect(read()).rejects.toMatchObject({ code: 'INTERNAL' });
  await expect(api.call('checkInVisitor', command.input, { idempotencyKey }))
    .rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME', retry: 'LOOKUP' });
  await expect(read()).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
});
