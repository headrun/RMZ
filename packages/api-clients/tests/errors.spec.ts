import { expect, it, vi } from 'vitest';
import { guidance, statusByCode, type ErrorCode } from '@rmz/contracts';
import { ApiError, createApiClient, type ApiResponse, type ApiTransport } from '../src/index.ts';
import { authority, command, correlationId, headers, idempotencyKey, listing, ok } from './fixtures.ts';

function rejected(code: ErrorCode, retryAfter?: string): ApiResponse {
  return {
    status: statusByCode[code], headers: { ...headers, 'Retry-After': retryAfter },
    body: { code, message: 'sensitive upstream details', correlationId: correlationId(), retry: guidance[code][1] },
  };
}

it('exposes canonical error guidance without raw error data or automatic retries', async () => {
  for (const code of Object.keys(statusByCode) as ErrorCode[]) {
    const transport = vi.fn<ApiTransport>(async () => rejected(code));
    const api = createApiClient({ authority, transport, correlationId });
    const error = await api.call('listExpectedVisitors', listing.input).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      code, message: guidance[code][0], status: statusByCode[code],
      correlationId: correlationId(), retry: guidance[code][1],
    });
    expect(JSON.stringify(error)).not.toContain('sensitive');
    expect(transport).toHaveBeenCalledTimes(1);
  }
});

it('respects numeric and HTTP-date Retry-After guidance and ignores malformed values', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 0, 1));
  try {
    for (const [value, ms] of [
      ['120', 120_000], ['0', 0], ['Thu, 01 Jan 2026 00:00:03 GMT', 3_000],
      ['Wed, 31 Dec 2025 23:59:59 GMT', 0], ['-1', undefined], ['1.5', undefined],
      ['99999999999999999', Number.MAX_SAFE_INTEGER], ['invalid', undefined],
    ] as const) {
      const api = createApiClient({ authority, correlationId, transport: async () => rejected('RATE_LIMITED', value) });
      await expect(api.call('listExpectedVisitors', listing.input))
        .rejects.toMatchObject({ code: 'RATE_LIMITED', retry: 'BACKOFF', retryAfterMs: ms });
    }
  } finally {
    clock.mockRestore();
  }
});

it('rejects invalid status, output, correlation or retry envelopes without leaking a payload', async () => {
  const responses: ApiResponse[] = [
    null as unknown as ApiResponse,
    { status: 200, body: listing.output } as ApiResponse,
    { ...ok, status: 201 },
    { ...ok, body: { ...listing.output, privateInfo: 'sensitive' } },
    { ...ok, headers: { 'x-correlation-id': 'another' } },
    { ...ok, headers: { ...headers, 'X-Correlation-Id': 'another' } },
    { ...rejected('RATE_LIMITED'), status: 400 },
    { ...rejected('RATE_LIMITED'), body: { code: 'RATE_LIMITED', retry: 'BACKOFF', correlationId: 'other', message: 'sensitive' } },
    { ...rejected('FORBIDDEN'), status: 400, body: { code: 'INVALID_INPUT', retry: 'BACKOFF', correlationId: correlationId(), message: 'sensitive' } },
  ];
  for (const response of responses) {
    const api = createApiClient({ authority, correlationId, transport: async () => response });
    await expect(api.call('listExpectedVisitors', listing.input))
      .rejects.toMatchObject({ code: 'INTERNAL', message: guidance.INTERNAL[0], retry: 'NEVER' });
  }
});

it('treats a transport failure as backoff for a read and as a status lookup for a command', async () => {
  const transport = vi.fn<ApiTransport>().mockRejectedValue(new Error('sensitive token or contact'));
  const api = createApiClient({ authority, transport, correlationId });
  await expect(api.call('listExpectedVisitors', listing.input))
    .rejects.toMatchObject({ code: 'UNAVAILABLE', retry: 'BACKOFF', message: guidance.UNAVAILABLE[0] });
  await expect(api.call('checkInVisitor', command.input, { idempotencyKey }))
    .rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME', retry: 'LOOKUP', message: guidance.UNKNOWN_OUTCOME[0] });
  expect(transport).toHaveBeenCalledTimes(2);
});

it('retains the original operation key and never replays an ambiguous check-in', async () => {
  for (const response of [
    rejected('INTERNAL'), rejected('UNAVAILABLE'), rejected('UNKNOWN_OUTCOME'), ok,
    { status: 502, headers }, { status: 200, headers: {}, body: command.output },
    { status: 401, headers: {} }, { status: 403, headers: {} },
  ]) {
    const transport = vi.fn<ApiTransport>(async () => response);
    const api = createApiClient({ authority, transport, correlationId });
    await expect(api.call('checkInVisitor', command.input, { idempotencyKey }))
      .rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME', retry: 'LOOKUP' });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0][0].headers['idempotency-key']).toBe(idempotencyKey);
  }
  const api = createApiClient({ authority, correlationId, transport: async () => rejected('IDEMPOTENCY_CONFLICT') });
  await expect(api.call('checkInVisitor', command.input, { idempotencyKey }))
    .rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', retry: 'NEVER' });
});
