import { authority, type Authority } from '@rmz/contracts';
import { ApiError, createApiClient, type ApiClient } from '../../../packages/api-clients/src/index.ts';
import type { BrowserJournal } from '../../../packages/api-clients/src/browser-journal.ts';
import type { PilotSession } from '../client/index.ts';
import { sameBinding } from '../client/context.ts';
import { journalTtlMs } from '../client/recovery.ts';
import { guestHost, parseGuestRequest, type GuestLinkAccess } from '../visits/guest-client.ts';
import { openNativeJournal } from './journal';
import { nativeUUID } from './storage';
import {
  logoutNative, nativeApiTransport, nativeContext, nativeGuestLink, nativeLookup, rememberLogin, verifyNativeCode,
  type MobilePortal,
} from './transport';

export interface NativePilotSession extends PilotSession {
  readonly newId: () => string;
}

const denied = () => new ApiError('FORBIDDEN', 'pilot');
const expired = () => new ApiError('UNAUTHENTICATED', 'pilot');

// A context alone is never a native entry point. Each new generation starts
// with an interactive proof, including after an app restart or operator change.
export async function signInNative(portal: MobilePortal, method: 'email' | 'employer', code: string, signal: AbortSignal) {
  const proof = await verifyNativeCode(portal, method, code, signal);
  if (signal.aborted) throw expired();
  if (proof.state === 'REVIEW') return proof;
  const { actor, csrf } = await nativeContext(portal, signal).catch(() => {
    throw new ApiError('UNAVAILABLE', 'pilot');
  });
  try {
    if (signal.aborted) throw expired();
    await rememberLogin(portal, actor.sessionId);
    if (signal.aborted || Date.parse(actor.expiresAt) <= Date.now()) throw expired();
  } catch {
    await logoutNative(portal, actor.sessionId);
    throw new ApiError('UNAVAILABLE', 'pilot');
  }
  return { state: 'READY', session: bind(portal, actor, csrf) } as const;
}

function bind(portal: MobilePortal, actor: Awaited<ReturnType<typeof nativeContext>>['actor'], csrf: string): NativePilotSession {
  const generation = new AbortController();
  const clients = new Set<ApiClient>();
  const journals = new Set<BrowserJournal>();
  const expires = Date.parse(actor.expiresAt);
  let duty: string | undefined;
  let revocation: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout>;

  function close() {
    if (generation.signal.aborted) return;
    clearTimeout(timer);
    generation.abort();
    for (const journal of journals) journal.close();
    for (const api of clients) api.close();
    journals.clear();
    clients.clear();
  }

  function logout(): Promise<void> {
    close();
    return revocation ??= logoutNative(portal, actor.sessionId).catch(error => {
      revocation = undefined;
      throw error;
    });
  }

  function schedule() {
    const left = expires - Date.now();
    if (left <= 0) return close();
    timer = setTimeout(schedule, Math.min(left, 86_400_000));
  }

  function check() {
    if (Date.now() >= expires) close();
    if (generation.signal.aborted) throw expired();
  }

  async function revalidate(signal?: AbortSignal) {
    if (signal?.aborted || generation.signal.aborted) return false;
    try {
      check();
      const scope = signal ? AbortSignal.any([generation.signal, signal]) : generation.signal;
      const current = await nativeContext(portal, scope, actor.sessionId);
      check();
      if (signal?.aborted) return false;
      if (current.csrf === csrf && sameBinding(actor, current.actor)) return true;
    } catch {
      if (signal?.aborted) return false;
    }
    close();
    return false;
  }

  function member(candidate: Authority) {
    check();
    const parsed = authority.safeParse(candidate);
    if (!parsed.success) throw denied();
    const grant = actor.authorities.find(item => item.grantId === parsed.data.grantId);
    if (!grant || JSON.stringify(grant) !== JSON.stringify(parsed.data)) throw denied();
    return grant;
  }

  function createClient(candidate: Authority) {
    const grant = member(candidate);
    if (portal !== 'customer') {
      if (duty && duty !== grant.grantId) throw denied();
      duty = grant.grantId;
    }
    const source = createApiClient({
      authority: grant, correlationId: nativeUUID,
      transport: nativeApiTransport(portal, grant, csrf, check),
    });
    const api: ApiClient = {
      async call(operation, input, options) {
        check();
        if (operation === 'issueLoginCode') throw denied();
        try {
          const value = await source.call(operation, input, options);
          check();
          if (!clients.has(api)) throw expired();
          return value;
        } catch (error) {
          if (clients.has(api) && !source.matches(grant)) close();
          else if (clients.has(api) && !options?.signal?.aborted && error instanceof ApiError &&
              (error.code === 'UNAVAILABLE' || error.code === 'UNKNOWN_OUTCOME')) {
            // An ambiguous command must reach the caller as such. Check
            // connectivity and authority independently, never resend it.
            void revalidate();
          }
          throw error;
        }
      },
      matches: other => !generation.signal.aborted && Date.now() < expires && source.matches(other),
      matchesBootstrap: () => false,
      close() {
        clients.delete(api);
        source.close();
      },
    };
    clients.add(api);
    return Object.freeze(api);
  }

  async function journal(candidate: Authority, api: ApiClient) {
    const grant = member(candidate);
    if (portal !== 'customer' || !clients.has(api) || !api.matches(grant)) throw denied();
    const lookup = nativeLookup(portal, grant);
    const current = await openNativeJournal({
      portal, api, authority: grant, ttlMs: journalTtlMs,
      authorize: async (_, signal) => api.matches(grant) && await revalidate(signal) && api.matches(grant),
      async lookup(ref, signal) {
        check();
        try {
          const receipt = await lookup(ref, signal);
          check();
          return receipt;
        } catch (error) {
          if (error instanceof ApiError && error.code === 'UNAUTHENTICATED') close();
          throw error;
        }
      },
    });
    if (!clients.has(api) || !api.matches(grant)) {
      current.close();
      throw expired();
    }
    journals.add(current);
    return {
      ...current,
      close() {
        journals.delete(current);
        current.close();
      },
    };
  }

  const sharing = new Set<string>();
  const issueGuestLink: GuestLinkAccess = async (candidate, raw, signal) => {
    check();
    const host = candidate && guestHost(actor, candidate);
    const input = parseGuestRequest(raw);
    if (!host || signal.aborted || sharing.has(input.memberId)) throw denied();
    sharing.add(input.memberId);
    try {
      const receipt = await nativeGuestLink(host, csrf, input, AbortSignal.any([signal, generation.signal]));
      check();
      if (signal.aborted) throw expired();
      return receipt;
    } catch (error) {
      if (error instanceof ApiError && error.code === 'UNAUTHENTICATED') close();
      throw error;
    } finally {
      sharing.delete(input.memberId);
    }
  };

  schedule();
  check();
  return Object.freeze({
    ...actor, signal: generation.signal, newId: nativeUUID, createClient, journal, close, logout, revalidate,
    ...(guestHost(actor) && { issueGuestLink }),
    async tenant() { throw denied(); },
  });
}
