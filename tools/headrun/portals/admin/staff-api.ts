import { operations } from '@rmz/contracts';
import { ApiError } from '../../../../packages/api-clients/src/index.ts';
import type { PilotContext } from '../../client/context.ts';
import { staffCommand, staffResult, staffRoster, type StaffCommand, type StaffResult, type StaffRoster } from '../../staff/contracts.ts';
import { staffJournal, type StaffReference } from './staff-journal.ts';

export type StaffAccess = {
  open: (signal: AbortSignal) => Promise<{ roster: StaffRoster; asOf: number; recovered?: StaffResult }>;
  change: (input: StaffCommand, signal: AbortSignal) => Promise<StaffResult>;
};

function receipt(raw: unknown, value: StaffReference) {
  const result = staffResult.safeParse(raw);
  if (!result.success || result.data.operationId !== value.operationId || result.data.action !== value.action ||
      result.data.revision !== value.revision || result.data.slotId !== value.slotId) {
    throw new ApiError('UNKNOWN_OUTCOME', value.operationId);
  }
  return result.data;
}

// The session host owns credentials and the server checks MFA, grant, duty
// revision and current employment at commit. No role or permission is posted.
export function createStaffAccess(context: PilotContext, csrf: string, lifetime: AbortSignal,
  active: () => void): StaffAccess | undefined {
  const admins = context.authorities.filter(row => row.role === 'site-admin');
  const [admin] = admins;
  if (context.portal !== 'admin' || !context.staffEnabled || !context.mfaVerified || admins.length !== 1 ||
      admin.tenant !== 'headrun' || admin.campus !== 'headrun-pilot' || admin.resource !== admin.tenant ||
      admin.sessionId !== context.sessionId || admin.grantId !== 'pilot-site-admin-headrun' ||
      admin.principal !== 'pilot-administrator' || admin.shiftId || admin.grantVersion !== 1 ||
      !admin.permissions.includes(operations.getIdentitySession.permission) ||
      !admin.permissions.includes(operations.assignOperatorDuty.permission)) return;
  const headers = { 'x-rmz-session-id': context.sessionId, 'x-rmz-grant-id': admin.grantId, 'x-csrf-token': csrf };
  const path = '/_auth/admin/staff';
  function scoped(consumer: AbortSignal) {
    const signal = AbortSignal.any([lifetime, consumer, AbortSignal.timeout(15_000)]);
    function check() {
      signal.throwIfAborted();
      active();
    }
    return {
      journal: () => staffJournal(admin, signal, check),
      async request(suffix = '', command?: StaffCommand) {
        check();
        const response = await fetch(path + suffix, {
          mode: 'same-origin', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
          referrerPolicy: 'no-referrer', signal,
          ...(command ? { method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
            body: JSON.stringify(command) } : { method: 'GET', headers }),
        });
        check();
        if (!response.redirected) {
          if (response.status === 401) throw new ApiError('UNAUTHENTICATED', 'staff');
          if (response.status === 403) throw new ApiError('FORBIDDEN', 'staff');
          if (response.status === 400) throw new ApiError('INVALID_INPUT', 'staff');
          if (response.status === 409) throw new ApiError('VERSION_CONFLICT', 'staff');
          if (response.status === 429) throw new ApiError('RATE_LIMITED', 'staff');
          if (response.status === 200 && /^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
            const body: unknown = await response.json();
            check();
            return body;
          }
        }
        throw new ApiError('UNAVAILABLE', 'staff');
      },
    };
  }

  return {
    async open(signal) {
      const { request, journal } = scoped(signal);
      const pending = await (await journal()).pending();
      let recovered: StaffResult | undefined;
      if (pending) {
        try {
          recovered = receipt(await request('/' + pending.value.operationId), pending.value);
          await pending.clear();
        } catch (error) {
          if (error instanceof ApiError && error.code === 'UNAUTHENTICATED') throw error;
          throw new ApiError('UNKNOWN_OUTCOME', pending.value.operationId);
        }
      }
      const roster = staffRoster.parse(await request());
      if (new Set(roster.slots.map(s => s.slotId)).size !== roster.slots.length ||
          new Set(roster.members.map(m => m.employmentId)).size !== roster.members.length ||
          new Set(roster.members.map(m => m.displayName)).size !== roster.members.length) {
        throw new ApiError('UNAVAILABLE', 'staff');
      }
      return { roster, recovered, asOf: Date.now() };
    },
    async change(input, signal) {
      const command = staffCommand.safeParse(input);
      if (!command.success) throw new ApiError('INVALID_INPUT', 'staff');
      const { request, journal } = scoped(signal);
      const pending = await (await journal()).reserve(command.data);
      try {
        const result = receipt(await request('', command.data), pending.value);
        await pending.clear();
        return result;
      } catch (error) {
        if (error instanceof ApiError && error.status < 500) {
          // The private endpoint refuses invalid, stale and unauthorized
          // commands before commit. A missing status is never a refusal.
          await pending.clear();
          throw error;
        }
        throw new ApiError('UNKNOWN_OUTCOME', pending.value.operationId);
      }
    },
  };
}
