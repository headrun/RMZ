import type { Authority } from '@rmz/contracts/core';
import { onlineManager } from '@tanstack/react-query';
import type { OperationalApp, OperationalBindings, Reconciliation, ShiftAdapter } from '../../../../packages/mobile-auth-session/src/index';
import { journalTtlMs, logoutPilot, openPilotSession, type PilotSession } from '../../client';
import { browserShiftStorage } from './storage';
import { pilotReader } from './reader';
import {
  facilitiesTeam, hasRelief, originalOperator, reliefOfficer, roles, selectDuty, type DutyRole as BrowserRole,
} from './grants';

export { hasRelief, roles, selectDuty, type BrowserRole };

function observeDuty(change: Parameters<ShiftAdapter['observe']>[0]) {
  const listeners = new AbortController();
  const { signal } = listeners;
  let idle: ReturnType<typeof setTimeout>;
  const arm = () => {
    clearTimeout(idle);
    idle = setTimeout(() => change('idle'), 5 * 60_000);
  };
  for (const event of ['pointerdown', 'keydown', 'wheel']) {
    window.addEventListener(event, arm, { capture: true, passive: true, signal });
  }
  window.addEventListener('offline', () => change('background'), { signal });
  window.addEventListener('online', () => change('reconnect'), { signal });
  window.addEventListener('pagehide', () => change('background'), { signal });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) change('background');
  }, { signal });
  arm();
  return () => { clearTimeout(idle); listeners.abort(); };
}

export function createBrowserDuty(app: OperationalApp, commands: Reconciliation['commands'],
  notify: (message: string) => void) {
  const storage = browserShiftStorage(app);
  const reader = pilotReader();
  let selected: BrowserRole = roles[app][0];
  let relief = false;
  let pilot: PilotSession | undefined;
  let current: Authority | undefined;
  let ended = false;
  let retire: Parameters<ShiftAdapter['observe']>[0] | undefined;
  const support = () => notify('Cannot confirm this submission. Contact the pilot administrator before repeating it.');

  const adapter: ShiftAdapter = {
    app, storage,
    async authenticateAndVerifyDuty(signal) {
      if (ended || signal.aborted || document.hidden || !navigator.onLine) return null;
      notify('');
      const session = await openPilotSession(app, signal).catch(() => undefined);
      if (!session) {
        if (!signal.aborted) notify('Session unavailable. Reload to sign in again.');
        return null;
      }
      const authority = selectDuty(session, app, selected, relief);
      const expiresAt = Date.parse(session.expiresAt);
      if (!authority || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
        session.close();
        notify('This duty is unavailable for your account. Check your assignment.');
        return null;
      }
      pilot = session;
      // The only credential is the host's HttpOnly cookie. The controller
      // receives a short-lived local nonce, never a session ID or bearer.
      return { app, authority, expiresAt, sessionVersion: authority.grantVersion,
        bindingId: authority.grantId, secret: crypto.randomUUID() };
    },
    async initializeScope(auth, _cache, signal) {
      const session = pilot;
      if (!session || session.signal.aborted || document.hidden || !navigator.onLine) throw new Error('Inactive duty');
      // A reconnect while the previous QuerySession was unmounted does
      // not reach its listener. Start this generation from actual connectivity.
      onlineManager.setOnline(navigator.onLine);
      current = auth;
      const expire = () => { if (!signal.aborted) retire?.('expired'); };
      session.signal.addEventListener('abort', expire, { once: true, signal });
      let timer: ReturnType<typeof setTimeout>;
      async function refresh() {
        if (signal.aborted || !session) return;
        if (!await session.revalidate(signal).catch(() => false)) return expire();
        if (!signal.aborted) timer = setTimeout(refresh, 30_000);
      }
      timer = setTimeout(refresh, 30_000);
      signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
    },
    observe(change) {
      retire = change;
      const stop = observeDuty(change);
      return () => { retire = undefined; stop(); };
    },
    cancelRequests() {
      current = undefined;
      pilot?.close();
      pilot = undefined;
    },
    // The existing controller aborts the generation synchronously. The provider
    // owns the query session and unmounts the keyed form tree. These apps have
    // a single route and no push registrations, persisted drafts or file cache.
    stopPollingAndSubscriptions() {},
    stopDevicesAndUploads: reader.drain,
    clearQueriesAndMutations() {},
    resetStoresAndForms() {},
    resetNavigation() {},
    clearTemporaryMedia() {},
    suppressPreviews() {},
    removeNotifications() {},
    async revoke(ref, signal) {
      await logoutPilot(app, ref.sessionId);
      signal?.throwIfAborted();
      ended = true;
      return { sessionRevoked: true, bindingRevoked: true };
    },
    reconciliation: {
      commands, ttlMs: journalTtlMs,
      newOperationId: () => crypto.randomUUID(),
      async authorize(ref, auth, signal) {
        // Only the original assignment may review here. The app provider
        // performs the original operation lookup with the newly verified SDK.
        if (signal.aborted || current !== auth || !pilot || !originalOperator(ref, auth)) return 'denied';
        return await pilot.revalidate(signal) && !signal.aborted && current === auth ? 'eligible' : 'denied';
      },
      async lookup() { throw new Error('The app-specific status reader is required'); },
      async openCase() {
        // No staffed case connector in this pilot. Never manufacture a receipt
        // or clear an unresolved command on an attempted transfer.
        support();
        throw new Error('Staffed review required');
      },
      storageUnavailable: support,
    },
  };

  const createClient: OperationalBindings['createClient'] = (auth, signal) => {
    if (current !== auth || !pilot || signal.aborted || pilot.signal.aborted) throw new Error('Inactive duty');
    return pilot.createClient(auth);
  };
  return {
    adapter, createClient, scan: reader.scan,
    choose(role: BrowserRole, secondary = false) { selected = role; relief = secondary; },
    replacement() {
      if (pilot && current) return reliefOfficer(pilot, app, selected, relief);
    },
    facilitiesStaff() {
      return pilot && current ? facilitiesTeam(pilot, app, current) : [];
    },
    ended: () => ended,
  };
}

export type BrowserDuty = ReturnType<typeof createBrowserDuty>;
