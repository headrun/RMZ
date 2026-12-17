// @vitest-environment jsdom

import { act, createElement, StrictMode, useLayoutEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { focusManager, onlineManager } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, expectTypeOf, it, vi } from 'vitest';
import { createApiClient, type ApiRequest, type ApiResponse, type ApiTransport } from '@rmz/api-clients';
import { operations, type Authority, type Output } from '@rmz/contracts';
import {
  createQuerySession, InactiveSessionError, QuerySessionProvider, useGetFoodPickupCode,
  useGetParcelPickupCode, useGetValetPin, type QuerySession,
} from '../src/index.ts';
import { lifecycle } from '../src/session.ts';

const actor: Authority = {
  tenant: 'headrun', campus: 'headrun-pilot', principal: 'guest-a', role: 'visitor', resource: 'visit-a',
  grantId: 'grant-a', grantVersion: 1, sessionId: 'session-a', permissions: [operations.getValetPin.permission],
};
const valet = operations.getValetPin.example;
let node: HTMLDivElement;
let root: Root;
let session: QuerySession;
let result: ReturnType<typeof useGetValetPin>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  node = document.createElement('div');
  root = createRoot(node);
});
afterEach(async () => {
  await act(async () => root.unmount());
  session.close();
  focusManager.setFocused(undefined);
  onlineManager.setOnline(true);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function start(transport: ApiTransport) {
  session = createQuerySession(actor, createApiClient({ authority: actor, transport }));
  const cache = session[lifecycle].snapshot()!.cache;
  const cached = vi.fn();
  cache.getQueryCache().subscribe(cached);
  cache.getMutationCache().subscribe(cached);
  return cached;
}
function answer(request: ApiRequest, id: string = valet.input.id, life = 10_000): ApiResponse {
  return {
    status: 200, headers: { 'x-correlation-id': request.headers['x-correlation-id'], etag: '"legacy"' },
    body: { ...valet.output, id, expiresAt: new Date(Date.now() + life).toISOString() },
  };
}
function Display({ enabled, id }: { enabled: boolean; id: string }) {
  const reveal = useGetValetPin({ id }, { enabled, poll: { kind: 'handover', terminal: () => false } });
  useLayoutEffect(() => { result = reveal; }, [reveal]);
  return reveal.data?.pin ?? 'hidden';
}
async function show(enabled: boolean, id: string = valet.input.id) {
  await act(async () => root.render(createElement(StrictMode, null,
    createElement(QuerySessionProvider, { session }, createElement(Display, { enabled, id })))));
}

it('keeps typed one-shot results only for an enabled, unexpired mounted display', async () => {
  expectTypeOf<ReturnType<typeof useGetValetPin>['data']>().toEqualTypeOf<Output<'getValetPin'> | undefined>();
  expectTypeOf<ReturnType<typeof useGetParcelPickupCode>['data']>().toEqualTypeOf<Output<'getParcelPickupCode'> | undefined>();
  expectTypeOf<ReturnType<typeof useGetFoodPickupCode>['refetch']>().returns.toEqualTypeOf<Promise<Output<'getFoodPickupCode'>>>();
  const transport = vi.fn<ApiTransport>(async request => answer(request));
  const cached = start(transport);
  await show(false);
  await expect(result.refetch()).rejects.toThrow(InactiveSessionError);
  expect(transport).not.toHaveBeenCalled();
  await show(true);
  const first = result;
  expect(first.isFetchedAfterMount && first.isSuccess).toBe(true);
  expect(node.textContent).toBe(valet.output.pin);
  await act(async () => vi.advanceTimersByTimeAsync(9_999));
  expect(transport).toHaveBeenCalledTimes(1);
  expect(result.data?.pin).toBe(valet.output.pin);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(first.data).toBeUndefined();
  expect(node.textContent).toBe('hidden');
  await act(async () => { await result.refetch(); });
  expect(result.data?.pin).toBe(valet.output.pin);
  expect(first.data).toBeUndefined();
  const second = result;
  await show(false);
  expect(second.data).toBeUndefined();
  expect(result.data).toBeUndefined();
  await expect(second.refetch()).rejects.toThrow(InactiveSessionError);
  await show(true);
  const third = result;
  await act(async () => root.render(null));
  expect(third.data).toBeUndefined();
  expect(transport).toHaveBeenCalledTimes(3);
  expect(cached).not.toHaveBeenCalled();
});

it('discards a hidden or replaced reply even when its transport ignores cancellation', async () => {
  const pending: { request: ApiRequest; finish: (reply: ApiResponse) => void }[] = [];
  const cached = start(request => new Promise(finish => pending.push({ request, finish })));
  await show(true);
  expect(result.isFetching).toBe(true);
  await show(false);
  expect(pending[0].request.signal.aborted).toBe(true);
  await show(true);
  await show(true, 'ticket-b');
  expect(pending[1].request.signal.aborted).toBe(true);
  await act(async () => {
    pending[2].finish(answer(pending[2].request, 'ticket-b'));
    pending[0].finish(answer(pending[0].request));
    pending[1].finish(answer(pending[1].request));
  });
  expect(result.data?.id).toBe('ticket-b');
  const visible = result;
  await act(async () => { session.suspend(); });
  expect(visible.data).toBeUndefined();
  expect(node.textContent).toBe('');
  expect(cached).not.toHaveBeenCalled();
});

it('clears a visible proof on focus, network or scope loss and never replays on resume', async () => {
  const transport = vi.fn<ApiTransport>(async request => answer(request));
  const cached = start(transport);
  await show(true);
  for (const change of [focusManager.setFocused.bind(focusManager), onlineManager.setOnline.bind(onlineManager)]) {
    const visible = result;
    await act(async () => change(false));
    expect(node.textContent).toBe('hidden');
    expect(visible.data).toBeUndefined();
    await expect(result.refetch()).rejects.toThrow(InactiveSessionError);
    await act(async () => change(true));
    expect(node.textContent).toBe('hidden');
    await act(async () => { await result.refetch(); });
    expect(result.data?.pin).toBe(valet.output.pin);
    expect(visible.data).toBeUndefined();
  }
  await act(async () => session.invalidate('getValetPin'));
  expect(result.data).toBeUndefined();
  expect(transport).toHaveBeenCalledTimes(3);
  expect(cached).not.toHaveBeenCalled();
});

it('never shows a mismatched, expired or denied credential and erases a previous success', async () => {
  const cached = start(vi.fn<ApiTransport>()
    .mockImplementationOnce(async request => answer(request, 'another-ticket'))
    .mockImplementationOnce(async request => answer(request, valet.input.id, 0))
    .mockImplementationOnce(async request => answer(request))
    .mockResolvedValueOnce({ status: 403, headers: {} }));
  await show(true);
  expect(result.error).toMatchObject({ code: 'INTERNAL' });
  expect(result.data).toBeUndefined();
  await act(async () => { await expect(result.refetch()).rejects.toMatchObject({ code: 'EXPIRED' }); });
  expect(result.data).toBeUndefined();
  await act(async () => { await result.refetch(); });
  const visible = result;
  expect(visible.data?.pin).toBe(valet.output.pin);
  await act(async () => { await expect(result.refetch()).rejects.toMatchObject({ code: 'FORBIDDEN' }); });
  expect(visible.data).toBeUndefined();
  expect(result.data).toBeUndefined();
  expect(node.textContent).toBe('hidden');
  expect(cached).not.toHaveBeenCalled();
});
