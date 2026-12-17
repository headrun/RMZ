import { onlineManager } from '@tanstack/react-query';
import { ApiError } from '../../../packages/api-clients/src/index.ts';
import { visitorRevision, visitorUnavailable } from './context.ts';
import { logoutPilot, openPilotSession, type PilotSession } from './index.ts';

type SignOut = () => Promise<void>;
export type PilotView =
  | { state: 'checking' | 'offline' | 'locked' | 'ending' }
  | { state: 'error' | 'pending'; retry: () => void; visitUnavailable?: boolean }
  | { state: 'ready'; session: PilotSession; signOut: SignOut; generation: number };

const idleMs = 5 * 60_000;

export function observePilot(portal: 'admin' | 'tenant' | 'partner' | 'visitor' | 'customer', show: (view: PilotView) => void, cover: () => void) {
  const events = new AbortController();
  const { signal } = events;
  let opening: AbortController | undefined;
  let active: PilotSession | undefined;
  let generation = 0;
  let pending: string | undefined;
  let signingOut = false;
  let idle: ReturnType<typeof setTimeout>;
  let refresh: ReturnType<typeof setTimeout>;
  let lastActivity = Date.now();
  let idleOwner: string | undefined;

  function retire() {
    cover();
    clearTimeout(refresh);
    opening?.abort();
    opening = undefined;
    const old = active;
    active = undefined;
    old?.close();
  }

  async function end(sessionId: string) {
    if (signal.aborted || signingOut) return;
    pending = sessionId;
    signingOut = true;
    clearTimeout(idle);
    retire();
    show({ state: 'ending' });
    try {
      await logoutPilot(portal, sessionId);
      if (!signal.aborted) location.replace('/' + portal);
    } catch {
      signingOut = false;
      if (!signal.aborted) show({ state: 'pending', retry: () => void end(sessionId) });
    }
  }

  function arm(sessionId: string) {
    clearTimeout(idle);
    const wait = lastActivity + idleMs - Date.now();
    if (wait <= 0) void end(sessionId);
    else idle = setTimeout(() => arm(sessionId), wait);
  }

  function touch() {
    if (active && !document.hidden && navigator.onLine) {
      if (Date.now() >= lastActivity + idleMs) return void end(active.sessionId);
      lastActivity = Date.now();
      arm(active.sessionId);
    }
  }

  function suspend() {
    if (pending || signal.aborted) return;
    retire();
    show({ state: navigator.onLine ? 'locked' : 'offline' });
  }

  async function resume() {
    if (signal.aborted || pending || active || opening) return;
    if (document.hidden || !navigator.onLine) return suspend();
    const attempt = new AbortController();
    opening = attempt;
    show({ state: 'checking' });
    let session: PilotSession;
    try {
      // Suspended personal views may resume only the login they covered.
      // A replacement cookie from a different tab belongs to a new page.
      session = (portal === 'visitor' || portal === 'customer') && idleOwner
        ? await openPilotSession(portal, attempt.signal, idleOwner)
        : await openPilotSession(portal, attempt.signal);
    } catch (error) {
      if (attempt.signal.aborted) return;
      opening = undefined;
      if (error instanceof ApiError && error.code === 'UNAUTHENTICATED') {
        clearTimeout(idle);
        show({ state: 'locked' });
      } else show({
        state: 'error', retry: () => void resume(),
        visitUnavailable: portal === 'visitor' && error instanceof ApiError && error.code === 'FORBIDDEN',
      });
      return;
    }
    if (attempt.signal.aborted) return session.close();
    opening = undefined;
    if (document.hidden || !navigator.onLine || session.signal.aborted) {
      session.close();
      return suspend();
    }
    active = session;
    const signOut = async () => { if (active === session) await end(session.sessionId); };
    session.signal.addEventListener('abort', () => {
      if (active !== session) return;
      if (portal === 'visitor' && session.signal.reason === visitorRevision) {
        suspend();
        void resume();
        return;
      }
      if (portal === 'visitor' && session.signal.reason === visitorUnavailable) {
        retire();
        show({ state: 'error', visitUnavailable: true, retry: () => void resume() });
        return;
      }
      // A 401 or another tab's sign-out already retired this session.
      clearTimeout(idle);
      suspend();
    }, { once: true });
    const check = async () => {
      if (active === session && await session.revalidate() && active === session) {
        refresh = setTimeout(check, 30_000);
      }
    };
    // A login in another tab has its own idle deadline. An older suspended
    // page must not use its stale deadline to revoke the replacement.
    if (idleOwner !== session.sessionId) {
      idleOwner = session.sessionId;
      lastActivity = Date.now();
    }
    arm(session.sessionId);
    if (active !== session) return;
    // The last QueryClientProvider was unmounted while offline. Its online
    // listener may have missed the reconnect event while the view was locked.
    onlineManager.setOnline(navigator.onLine);
    refresh = setTimeout(check, 30_000);
    show({ state: 'ready', session, signOut, generation: ++generation });
  }

  for (const event of ['pointerdown', 'keydown', 'wheel']) {
    window.addEventListener(event, touch, { signal, capture: true, passive: true });
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) suspend();
    else void resume();
  }, { signal });
  window.addEventListener('offline', suspend, { signal });
  window.addEventListener('online', () => { if (pending) void end(pending); else void resume(); }, { signal });
  window.addEventListener('pagehide', suspend, { signal });
  window.addEventListener('pageshow', event => { if (event.persisted) void resume(); }, { signal });
  if (portal === 'visitor') {
    function refreshVisit() {
      if (pending || signal.aborted || (!active && !opening)) return;
      suspend();
      void resume();
    }
    window.addEventListener('rmz-visitor-refresh', refreshVisit, { signal });
    try {
      if (window.BroadcastChannel) {
        const channel = new window.BroadcastChannel('rmz-visitor-access');
        channel.onmessage = event => { if (event.data === 'refresh') refreshVisit(); };
        signal.addEventListener('abort', () => channel.close(), { once: true });
      }
    } catch { /* Manual refresh and periodic writer checks still apply. */ }
  }
  void resume();
  return () => {
    events.abort();
    clearTimeout(idle);
    retire();
  };
}
