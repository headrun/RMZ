import type { Input } from '@rmz/contracts';
import { authority, type Authority } from '@rmz/contracts/core';
import {
  createShiftController, type OperationalApp, type OperationalBindings,
  type Reconciliation, type ShiftAdapter, type ShiftStorage,
} from '@rmz/mobile-auth-session';
import { onlineManager } from '@tanstack/react-query';

import type { PilotSession } from '../client';
import { journalTtlMs } from '../client/recovery';
import {
  facilitiesTeam, hasRelief, originalOperator, reliefOfficer, roles, selectDuty, type DutyRole,
} from '../mobile/duty/grants';

type Login = Pick<PilotSession, 'portal' | 'sessionId' | 'signal' | 'authorities' | 'duties' | 'expiresAt' |
  'close' | 'revalidate' | 'createClient'>;
type Device = {
  app: OperationalApp;
  storage: ShiftStorage;
  uuid(): string;
  logout(portal: OperationalApp, sessionId: string): Promise<void>;
};
type Installation = Device & {
  commands: Reconciliation['commands'];
  notify(message: string): void;
  session?: Login;
};

export function createNativeDuty({ app, storage, uuid, logout, commands, notify, session }: Installation) {
  const choices = roles[app].flatMap(role =>
    (hasRelief(role) ? [false, true] : [false]).flatMap(relief =>
      session && selectDuty(session, app, role, relief) ? [{ role, relief }] : []));
  let selected: (typeof choices)[number] | undefined = choices[0];
  let attempted = false;
  let current: { auth: Authority; signal: AbortSignal } | undefined;
  const expiresAt = session ? Date.parse(session.expiresAt) : 0;
  const support = () => notify('Cannot confirm this submission. Contact the pilot administrator before repeating it.');

  function live(signal: AbortSignal) {
    return session && !session.signal.aborted && !signal.aborted && onlineManager.isOnline() &&
      Number.isSafeInteger(expiresAt) && Date.now() < expiresAt;
  }

  function bound(auth: Authority, signal: AbortSignal) {
    return current?.auth === auth && current.signal === signal && live(signal);
  }

  const adapter: ShiftAdapter = {
    app, storage,
    async authenticateAndVerifyDuty(signal) {
      if (!session || attempted) return null;
      attempted = true;
      if (!selected || !live(signal)) return null;
      const { role, relief } = selected;
      const grant = selectDuty(session, app, role, relief);
      // The OTP may have been completed some time before the operator chose a
      // role. Re-read the writer's exact binding before opening any operator data.
      if (!grant || !await session.revalidate(signal) || !live(signal) ||
          grant !== selectDuty(session, app, role, relief)) return null;
      return {
        app, authority: grant, expiresAt, sessionVersion: grant.grantVersion,
        bindingId: grant.grantId, secret: uuid(),
      };
    },
    async initializeScope(auth, _cache, signal) {
      if (!session || !attempted || !live(signal) || !selected) throw new Error('Inactive duty');
      const grant = selectDuty(session, app, selected.role, selected.relief);
      // The shift controller parses and freezes a fresh copy of the authority.
      if (!grant || JSON.stringify(authority.parse(grant)) !== JSON.stringify(auth)) throw new Error('Duty changed');
      current = { auth, signal };
    },
    observe(change) {
      // NativeLogin retires its signal synchronously on idle, background, expiry
      // and failed revalidation. Also stop immediately on a connectivity hint.
      const retire = () => change('expired');
      session?.signal.addEventListener('abort', retire, { once: true });
      const stop = onlineManager.subscribe(online => {
        if (!online) session?.close();
        change(online ? 'reconnect' : 'background');
      });
      return () => {
        session?.signal.removeEventListener('abort', retire);
        stop();
      };
    },
    cancelRequests() {
      current = undefined;
      // mount() performs an initial wipe before accepting any duty. That wipe
      // must not retire the just-authenticated session waiting for role selection.
      if (attempted) session?.close();
    },
    // The provider aborts its query session and unmounts the keyed form tree.
    // All five clients have one route, no file cache, scanner or push binding.
    stopPollingAndSubscriptions() {},
    stopDevicesAndUploads() {},
    clearQueriesAndMutations() {},
    resetStoresAndForms() {},
    resetNavigation() {},
    clearTemporaryMedia() {},
    suppressPreviews() {},
    removeNotifications() {},
    async revoke(ref, signal) {
      await logout(app, ref.sessionId);
      signal?.throwIfAborted();
      return { sessionRevoked: true, bindingRevoked: true };
    },
    reconciliation: {
      commands, ttlMs: journalTtlMs, newOperationId: uuid,
      async authorize(ref, auth, signal) {
        if (!session || !bound(auth, signal) || !originalOperator(ref, auth)) return 'denied';
        if (await session.revalidate(signal) && bound(auth, signal)) return 'eligible';
        if (!signal.aborted) session.close();
        return 'denied';
      },
      async lookup() { throw new Error('The app-specific status reader is required'); },
      async openCase() {
        // Keep the unresolved reference. The pilot has no staffed case writer.
        support();
        throw new Error('Staffed review required');
      },
      storageUnavailable: support,
    },
  };

  const createClient: OperationalBindings['createClient'] = (auth, signal) => {
    if (!session || !bound(auth, signal)) throw new Error('Inactive duty');
    return session.createClient(auth);
  };
  return {
    adapter, createClient, choices, scan: undefined,
    choose(role: DutyRole, relief = false) {
      if (attempted) return;
      selected = choices.find(value => value.role === role && value.relief === relief);
    },
    replacement() {
      if (session && selected && current && live(current.signal)) {
        return reliefOfficer(session, app, selected.role, selected.relief);
      }
    },
    facilitiesStaff() {
      return session && current && live(current.signal) ? facilitiesTeam(session, app, current.auth) : [];
    },
  };
}

export type NativeDuty = Omit<ReturnType<typeof createNativeDuty>, 'scan'> & {
  scan?(reader: string, signal: AbortSignal): Promise<Input<'validateCampusPass'>>;
};

// Cold boot or an interrupted handover must drain the *same* device fence before
// the OTP screen admits a new operator. No login or client is bound during this wipe.
export async function prepareNativeDuty(device: Device) {
  const { adapter } = createNativeDuty({ ...device, commands: {}, notify() {} });
  const cleanup = createShiftController(adapter);
  await cleanup.retryCleanup();
  if (cleanup.getSnapshot().phase !== 'locked') throw new Error('Shift cleanup pending');
}
