import { operations, type Authority } from '@rmz/contracts';
import { openWorkspace, type Binding } from '../../../../apps/web/rmz-portal/src/binding';
import { instant, workspaces, type Role } from '../../../../apps/web/rmz-portal/src/model';
import { ApiError } from '../../../../packages/api-clients/src';
import type { PilotSession } from '../../client';
import { pilotReader } from '../../mobile/duty/reader';
import { sampleDuty, samplePolicy, sampleRegistration } from '../../identity/samples';

const campusPermissions = new Set<string>([
  operations.createEmergencyBroadcast.permission, operations.getEmergencyBroadcast.permission,
  operations.getAccessOperationStatus.permission, operations.publishShuttleTimetable.permission,
  operations.listShuttleTimetables.permission, operations.getWorkplaceOperation.permission,
]);

type Assignment = Authority & { role: Role };
export type Workspace = {
  binding: Binding;
  recovery: 'clear' | 'resolved' | 'pending' | 'unavailable';
};

// The pilot has a separate synthetic principal per duty. Never turn a URL,
// role name, or a previously selected index into an authority.
export function assignments(session: PilotSession): readonly Assignment[] {
  const { authorities } = session;
  if (session.portal !== 'admin' || session.mfaVerified !== true || session.signal.aborted ||
      new Set(authorities.map(row => row.grantId)).size !== authorities.length ||
      !authorities.every((row): row is Assignment =>
        row.sessionId === session.sessionId && row.tenant === 'headrun' && row.campus === 'headrun-pilot' &&
        Object.hasOwn(workspaces, row.role) &&
        (row.role !== 'site-admin' || row.resource === row.tenant ||
          (row.resource === row.campus && !session.staffEnabled && !row.shiftId &&
           row.grantId === 'pilot-site-admin-' + row.campus &&
           row.permissions.includes(operations.getEmergencyBroadcast.permission) &&
           row.permissions.every(p => campusPermissions.has(p)))) &&
        row.principal === (row.role === 'site-admin' ? 'pilot-administrator' : 'pilot-' + row.role))) return [];
  return authorities;
}

export function campusDay(now: Date) {
  const businessDay = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
  const from = instant(businessDay + 'T00:00');
  const until = new Date(Date.parse(from) + 86_400_000).toISOString();
  return { businessDay, window: { from, until } };
}

function receptionReader(actor: Assignment, signal: AbortSignal): Binding['reader'] {
  if (actor.role !== 'reception' || actor.resource !== 'desk-a' || !actor.shiftId || signal.aborted) return;
  const { scan, drain } = pilotReader();
  if (!scan) return;
  signal.addEventListener('abort', () => { void drain(); }, { once: true });
  return {
    async presentation(parcelId) {
      const input = await scan(actor.resource, signal).catch(() => { throw new Error('NO_READER'); });
      signal.throwIfAborted();
      // S03 binds a recipient scan to one specific S05 parcel at this desk.
      return parcelId ? { ...input, scanId: 'parcel-' + parcelId + '-' + input.scanId } : input;
    },
  };
}

function visitorRefresh() {
  // Only a hint. The receiving browser must obtain its new authority from
  // the service, even when it did not receive this notification.
  try {
    const channel = new BroadcastChannel('rmz-visitor-access');
    try { channel.postMessage('refresh'); } finally { channel.close(); }
  } catch { /* Cross-tab hints are optional. Never replay a confirmed visit. */ }
}

export async function openAssignment(session: PilotSession, actor: Assignment, signal: AbortSignal,
  signOut: () => Promise<void>, retry: () => void): Promise<Workspace> {
  if (signal.aborted || !assignments(session).includes(actor) || !await session.revalidate(signal) || signal.aborted) {
    throw new Error('Assignment unavailable');
  }
  const api = session.createClient(actor);
  let journal: Awaited<ReturnType<PilotSession['journal']>> | undefined;
  let binding: Binding | null = null;
  function close() {
    journal?.close();
    if (binding) binding.session.close();
    else api.close();
  }
  signal.addEventListener('abort', close, { once: true });
  let recovery: Workspace['recovery'] = 'clear';
  try {
    journal = await session.journal(actor, api);
    if (!signal.aborted && await journal.pending()) {
      recovery = await journal.review() === 'RESOLVED' ? 'resolved' : 'pending';
    }
  } catch {
    // A failed or unreadable journal permits no writes, including after restart.
    recovery = 'unavailable';
  }
  if (!signal.aborted && !session.signal.aborted) {
    const siteSetup = actor.role === 'site-admin' && (session.exercisesDisabled || session.staffEnabled || session.registration)
      ? { registration: session.registration } : undefined;
    binding = openWorkspace({
      authority: actor, api, administratorMfa: session.mfaVerified,
      ...campusDay(new Date()),
      siteSetup,
      practice: actor.role === 'site-admin' && actor.resource === actor.tenant && !siteSetup ? {
        registration: sampleRegistration, policy: samplePolicy(1), duty: sampleDuty(),
      } : undefined,
      reader: receptionReader(actor, signal),
      onVisitChanged: actor.role === 'reception' ? visitorRefresh : undefined,
      journal: recovery === 'pending' || recovery === 'unavailable' ? undefined : journal?.portal,
      onLock: () => { if (!signal.aborted) void signOut(); },
      onRefresh: () => { if (!signal.aborted) retry(); },
    });
  }
  if (!binding) {
    close();
    throw new Error('Assignment unavailable');
  }
  // A publication can be withdrawn while a pilot session is still active.
  // An expired suggestion must not strand an editor on a failed preview.
  if (actor.role === 'content' && session.publicationId) {
    const id = session.publicationId;
    try {
      const publication = await binding.session.read('previewPublication', { id });
      if (publication.id !== id) throw new Error('Mismatched publication');
      binding.publicationId = id;
    } catch (error) {
      if (!(error instanceof ApiError && ['EXPIRED', 'NOT_FOUND'].includes(error.code))) {
        close();
        throw error;
      }
    }
  }
  return { binding, recovery };
}
