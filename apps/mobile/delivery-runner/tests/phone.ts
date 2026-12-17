import { jest } from '@jest/globals';
import { act, fireEvent, screen } from '@testing-library/react-native';
import { createApiClient, type ApiRequest, type ApiResponse } from '@rmz/api-clients';
import type { Authority } from '@rmz/contracts';
import { syntheticShift } from '../../../../packages/mobile-auth-session/tests/synthetic';
import { runnerCommands } from '../src/binding';
import type { Job } from '../src/Job';

export const stamp = '2026-12-16T07:12:00Z';
export const ready = { id: 'job-a', outletId: 'outlet-a', action: 'CLAIM', state: 'AVAILABLE', version: 1 } satisfies Job;
export const assigned = { ...ready, state: 'ASSIGNED', action: 'CONTINUE', version: 2 } satisfies Job;
export const picked = { ...assigned, state: 'PICKED_UP', version: 3 } satisfies Job;

export function fixture(...items: Job[]) {
  const auth: Authority = {
    principal: 'runner-a', tenant: 'tenant-a', campus: 'campus-a', role: 'runner', resource: 'outlet-a',
    sessionId: 'session-a', grantId: 'grant-a', grantVersion: 1, shiftId: 'shift-a',
    permissions: [...Object.keys(runnerCommands), 'runner-delivery.listDeliveryJobs',
      'runner-delivery.getDeliveryDestination', 'runner-delivery.getDeliveryOperation'],
  };
  const adapter = syntheticShift('delivery-runner', auth, runnerCommands);
  const calls: ApiRequest[] = [];
  let lostVersion = 0;
  const server = {
    items, auth, calls, adapter,
    desk: 'D-481', lost: '', status: 'COMMITTED', invalidDestination: false,
    intercept: async (_request: ApiRequest): Promise<ApiResponse | undefined> => undefined,
    writes: () => calls.filter(r => r.method === 'POST'),
  };
  async function transport(request: ApiRequest): Promise<ApiResponse> {
    calls.push(request);
    const override = await server.intercept(request);
    if (override) return override;
    const ok = (body: unknown) => ({ body, status: 200, headers: { 'x-correlation-id': request.headers['x-correlation-id'] } });
    const { path } = request;
    if (path === '/api/v1/deliveries') return ok({ items: server.items });
    if (path.endsWith('/destination')) return ok({
      id: 'job-a', version: server.items[0].version, outletId: server.invalidDestination ? 'other' : auth.resource,
      orderId: 'order-a', tower: 'Tower 7', floor: '04', desk: server.desk,
    });
    if (path.includes('/operations/')) return ok({
      operationId: path.split('/').at(-1),
      outcome: server.status === 'COMMITTED'
        ? { status: server.status, receipt: { id: 'job-a', state: 'DELIVERED', updatedAt: stamp, version: lostVersion } }
        : { status: server.status },
    });
    const version = server.items[0].version + 1;
    const next = path.endsWith('/claim') ? assigned : path.endsWith('/release') ? ready
      : path.endsWith('/pickup') || path.endsWith('/transfer/accept') ? picked
      : path.endsWith('/failure') ? { ...picked, state: 'HANDOVER_FAILED' as const }
      : path.endsWith('/transfer') ? { ...picked, state: 'TRANSFER_PENDING' as const } : null;
    server.items = next ? [{ ...next, version }] : [];
    if (server.lost && path.endsWith(server.lost)) {
      lostVersion = version;
      throw new Error('Dropped acknowledgement');
    }
    const receipt = { id: 'job-a', updatedAt: stamp, version };
    if (!next) return ok({ ...receipt, state: 'DELIVERED', orderId: 'order-a', completedAt: stamp });
    return ok({ ...receipt, state: next.state,
      ...(next.state === 'HANDOVER_FAILED' ? { reason: JSON.parse(request.body!).reason } : {}),
    });
  }
  function createClient(authority: Authority) {
    return createApiClient({ authority, correlationId: () => 'trace-1', transport });
  }
  return { auth, calls, adapter, writes: server.writes, state: server, createClient, transport };
}

export async function press(name: string) {
  await fireEvent.press(await screen.findByRole('button', { name }));
  // Flush the SDK observer's next-turn notifications inside React's test boundary.
  await act(async () => { await jest.advanceTimersByTimeAsync(1); });
}
