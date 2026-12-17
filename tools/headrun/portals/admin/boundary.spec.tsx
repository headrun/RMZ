// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { operations } from '@rmz/contracts';
import Admin from '../admin';

it('keeps records out of the static export and retires a verified admin session before confirming logout', async () => {
  const context = {
    portal: 'admin', sessionId: 'synthetic-admin', mfaVerified: true,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    authorities: [{
      principal: 'pilot-administrator', tenant: 'headrun', campus: 'headrun-pilot', resource: 'headrun',
      role: 'site-admin', grantId: 'admin-grant', grantVersion: 1, sessionId: 'synthetic-admin',
      permissions: [operations.listVerificationCases.permission, operations.decideVerification.permission],
    }],
  };
  const calls: { path: string; headers: Headers; method: string }[] = [];
  const wire = async (path: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    calls.push({ path, headers, method: init.method ?? 'GET' });
    if (path === '/_pilot/admin/context') {
      return Response.json(context, { headers: { 'x-csrf-token': 'synthetic' } });
    }
    if (path === '/_pilot/admin' + operations.listVerificationCases.path) {
      return Response.json(operations.listVerificationCases.example.output, {
        headers: { 'x-correlation-id': headers.get('x-correlation-id')! },
      });
    }
    return new Response(null, { status: 503 });
  };

  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', wire);
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    const html = renderToStaticMarkup(<Admin />);
    expect(html).not.toMatch(/synthetic-admin|review-a|Sign-up exceptions|\/preview/);
    expect(calls).toEqual([]);
    await act(async () => root.render(<Admin />));
    await vi.waitFor(async () => {
      await act(async () => { await Promise.resolve(); });
      expect(host.textContent).toContain('review-a');
    });
    const read = calls.find(call => call.path === '/_pilot/admin' + operations.listVerificationCases.path)!;
    expect(read.headers.get('x-rmz-grant-id')).toBe('admin-grant');
    expect(read.headers.get('x-rmz-session-id')).toBe('synthetic-admin');
    // jsdom has no encrypted browser store, so protected actions must stay unavailable.
    expect(host.querySelector('[data-review]')).toBeNull();
    const lock = Array.from(host.querySelectorAll('button')).find(button => button.textContent === 'Lock workspace')!;
    await act(async () => lock.click());
    expect(host.textContent).not.toContain('review-a');
    expect(host.textContent).toContain('Retry sign-out');
    const writes = calls.filter(call => call.method === 'POST');
    expect(writes.map(call => call.path)).toEqual(['/_auth/admin/logout']);
    expect(writes[0].headers.get('x-rmz-session-id')).toBe('synthetic-admin');
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
