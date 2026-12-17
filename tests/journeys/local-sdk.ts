import type { Authority } from '@rmz/contracts';
import { createApiClient, createFetchTransport } from '../../packages/api-clients/src/index.ts';
import type { buildGateway } from '../../services/api-edge-bff/src/index.ts';

export const origin = 'https://campus.example.invalid';

interface Trace {
  disconnected: Map<string, 'before' | 'after'>;
  notReceived: Map<string, string>;
  responses: { status: number; conditional: boolean; correlationId: string | undefined }[];
}

/** Keep the actual SDK codec, fetch adapter and HTTP routing. No socket or external URL is opened. */
export function localClient(app: ReturnType<typeof buildGateway>, actor: Authority, token: string,
  cookie?: string, trace?: Trace) {
  const send: typeof globalThis.fetch = async (url, init) => {
    const target = new URL(String(url), origin);
    if (target.origin !== origin || !init || (init.method !== 'GET' && init.method !== 'POST')) {
      throw new Error('Unexpected test transport request');
    }
    const headers = Object.fromEntries(new Headers(init.headers));
    if (cookie) {
      headers.cookie = '__Host-rmz-session=' + cookie;
      headers.origin = origin;
      headers['sec-fetch-site'] = 'same-origin';
    }
    const key = headers['idempotency-key'];
    const fault = trace?.disconnected.get(key);
    trace?.disconnected.delete(key);
    if (fault === 'before') {
      trace?.notReceived.set(key, actor.sessionId);
      throw new Error('Disconnected before receipt');
    }
    const reply = await app.inject({
      method: init.method, url: target.pathname + target.search, headers,
      ...(typeof init.body === 'string' ? { payload: init.body } : {}),
    });
    trace?.responses.push({
      status: reply.statusCode, conditional: !!headers['if-none-match'], correlationId: headers['x-correlation-id'],
    });
    if (fault === 'after') throw new Error('Disconnected after commit');
    const incoming = new Headers();
    for (const [name, value] of Object.entries(reply.headers)) {
      if (value !== undefined) incoming.set(name, String(value));
    }
    return new Response(reply.statusCode === 304 ? null : reply.body, { status: reply.statusCode, headers: incoming });
  };
  const transport = createFetchTransport(cookie
    ? { send, mode: 'browser', csrfToken: async () => 'challenge-a' }
    : { send, mode: 'bearer', origin, accessToken: async () => token });
  return createApiClient({ authority: actor, transport });
}
