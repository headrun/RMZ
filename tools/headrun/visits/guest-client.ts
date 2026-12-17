import { authority, instant, operations, type Authority } from '@rmz/contracts';
import { z } from 'zod';
import { ApiError } from '../../../packages/api-clients/src/index.ts';
import type { PilotContext } from '../client/context.ts';

// Private host bootstrap, separate from the public S05 operations.
export const guestRequest = z.strictObject({ id: z.uuid(), memberId: z.uuid() });
export const pilotGuestId = z.string().regex(/^(?:pilot-visitor|guest-(?:b|00[1-9]|0[1-9]\d|1\d\d|2[0-4]\d|250))$/);
export const guestProof = z.string().regex(/^[A-Za-z0-9_-]{123}$/);
const result = z.strictObject({ url: z.string().max(384), expiresAt: instant });
const forbidden = () => new ApiError('FORBIDDEN', 'pilot');
export type GuestLinkAccess = (actor: Authority, request: z.output<typeof guestRequest>, signal: AbortSignal) =>
  Promise<z.output<typeof result>>;

export function parseGuestRequest(body: unknown) {
  const parsed = guestRequest.safeParse(body);
  if (!parsed.success) throw new ApiError('INVALID_INPUT', 'pilot');
  return parsed.data;
}

export function parseGuestResult(body: unknown, origin: string) {
  const value = result.safeParse(body);
  const prefix = origin + '/invitation#';
  if (!value.success || !value.data.url.startsWith(prefix) ||
    !guestProof.safeParse(value.data.url.slice(prefix.length)).success || Date.parse(value.data.expiresAt) <= Date.now()) {
    throw forbidden();
  }
  return value.data;
}

type Scope = Pick<PilotContext, 'portal' | 'authorities' | 'sessionId' | 'expiresAt'>;

export function guestHost(scope: Scope, candidate?: Authority) {
  if (scope.portal !== 'customer' || !(Date.parse(scope.expiresAt) > Date.now())) return;
  const rows = scope.authorities.filter(actor => actor.role === 'employee' && actor.resource === 'tower-a' &&
    actor.tenant === 'headrun' && actor.campus === 'headrun-pilot' && actor.sessionId === scope.sessionId &&
    !actor.shiftId && z.uuid().safeParse(actor.principal).success &&
    actor.permissions.includes(operations.createVisit.permission) &&
    actor.permissions.includes(operations.listExpectedVisitors.permission));
  if (rows.length !== 1 || scope.authorities.some(row => row.principal !== rows[0].principal)) return;
  const parsed = authority.safeParse(candidate ?? rows[0]);
  if (parsed.success && JSON.stringify(parsed.data) === JSON.stringify(authority.parse(rows[0]))) return rows[0];
}

export function createGuestLinkAccess(
  scope: PilotContext, csrf: string, signal: AbortSignal, check: () => void,
): GuestLinkAccess | undefined {
  if (!guestHost(scope)) return;
  const pending = new Set<string>();
  return async (actor, request, caller) => {
    check();
    const host = actor && guestHost(scope, actor);
    const input = parseGuestRequest(request);
    if (!host || pending.has(input.memberId)) throw forbidden();
    const attempt = AbortSignal.any([signal, caller, AbortSignal.timeout(15_000)]);
    attempt.throwIfAborted();
    pending.add(input.memberId);
    try {
      const response = await fetch('/_pilot/customer/guest-link', {
        method: 'POST', credentials: 'same-origin', mode: 'same-origin', redirect: 'error',
        cache: 'no-store', referrerPolicy: 'no-referrer', signal: attempt,
        headers: { 'content-type': 'application/json', 'x-csrf-token': csrf, 'x-rmz-session-id': scope.sessionId,
          'x-rmz-grant-id': host.grantId },
        body: JSON.stringify(input),
      });
      if (response.status !== 200 || response.redirected ||
        !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) throw forbidden();
      const body: unknown = await response.json();
      check();
      attempt.throwIfAborted();
      return parseGuestResult(body, window.location.origin);
    } finally {
      pending.delete(input.memberId);
    }
  };
}
