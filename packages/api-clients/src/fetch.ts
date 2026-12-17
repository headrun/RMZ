import type { ApiTransport } from './wire.ts';

type Credential = (signal: AbortSignal) => Promise<string | undefined>;

export type FetchTransportOptions = {
  send?: typeof globalThis.fetch;
} & (
  | { mode: 'browser'; csrfToken: Credential }
  | { mode: 'bearer'; origin: string; accessToken: Credential }
);

/**
 * Supply a credential reader bound to this one session. The browser sends only its
 * same-origin HttpOnly cookie. Device and server adapters supply a short-lived token.
 */
export function createFetchTransport(options: FetchTransportOptions): ApiTransport {
  const { send = globalThis.fetch } = options;
  const browser = options.mode === 'browser';
  const readCredential = browser ? options.csrfToken : options.accessToken;
  const origin = browser ? '' : options.origin;
  if (!browser && (!origin.startsWith('https://') || new URL(origin).origin !== origin)) {
    throw new TypeError('The API requires a secure origin without a path.');
  }
  return async ({ path, headers, body, method, signal, bootstrap }) => {
    if (!path.startsWith('/api/v1/') || signal.aborted) throw new Error('Invalid request.');
    const outgoing = { ...headers };
    try {
      if (browser && method === 'POST') {
        const csrf = await readCredential(signal);
        if (!csrf || !/^[!-~]{1,512}$/.test(csrf) || csrf.includes(',')) throw new Error();
        outgoing['x-csrf-token'] = csrf;
      }
      if (!browser && !bootstrap) {
        const token = await readCredential(signal);
        if (!token || !/^[A-Za-z0-9._~+/-]+=*$/.test(token)) throw new Error();
        outgoing.authorization = 'Bearer ' + token;
      }
    } catch {
      // Failure was local, before dispatch. Leave the adapter error and credentials behind.
      return { status: 401, headers: { 'x-correlation-id': headers['x-correlation-id'] } };
    }
    if (signal.aborted) throw new Error('Request cancelled.');
    const response = await send(origin + path, {
      method, body, headers: outgoing, signal, redirect: 'error',
      cache: 'no-store', referrerPolicy: 'no-referrer',
      credentials: browser ? 'same-origin' : 'omit',
      ...(browser ? { mode: 'same-origin' } : {}),
    });
    if (response.redirected) throw new Error('Unexpected redirect.');
    const selected: Record<string, string> = {};
    for (const key of ['x-correlation-id', 'etag', 'retry-after']) {
      const value = response.headers.get(key);
      if (value !== null) selected[key] = value;
    }
    const json = /^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '');
    return {
      status: response.status, headers: selected,
      ...(json && ![304, 401, 403].includes(response.status) ? { body: await response.json() } : {}),
    };
  };
}
