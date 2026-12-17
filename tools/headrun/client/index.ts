import { authority, id, operations, type Authority, type Output } from '@rmz/contracts';
import { importReview, type ImportReviewQueue } from '@rmz/contracts/identity-and-tenancy';
import { z } from 'zod';
import { ApiError, createApiClient, createFetchTransport, type ApiClient } from '../../../packages/api-clients/src/index.ts';
import {
  bindTenantJournal, openBrowserJournal, type BrowserJournal, type BrowserJournalOptions, type Resolution,
} from '../../../packages/api-clients/src/browser-journal.ts';
import { interactions } from './interactions.ts';
import { parseContext, portalSlug, sameBinding, visitorRevision, visitorUnavailable, type PilotContext } from './context.ts';
import { journalTtlMs, recoveryKey } from './recovery.ts';
import { createStaffAccess, type StaffAccess } from '../portals/admin/staff-api.ts';
import { createGuestLinkAccess, type GuestLinkAccess } from '../visits/guest-client.ts';
import { tenantAdministrator } from '../portals/tenant/scope.ts';

export { journalTtlMs, recoveryKey, type PilotContext };

export interface PilotSession extends PilotContext {
  readonly signal: AbortSignal;
  createClient(actor: Authority): ApiClient;
  revalidate(signal?: AbortSignal): Promise<boolean>;
  journal(actor: Authority, api: ApiClient): Promise<BrowserJournal>;
  tenant(actor: Authority): Promise<ReturnType<typeof bindTenantJournal>>;
  requestImportReview?(grant: Authority, id: string, signal: AbortSignal): Promise<{ caseId: string }>;
  listImportReviews?(grant: Authority, signal: AbortSignal): Promise<ImportReviewQueue>;
  acceptImportReview?(grant: Authority, caseId: string, signal: AbortSignal): Promise<{ caseId: string }>;
  refreshTenantAssignment?(signal: AbortSignal): Promise<NonNullable<PilotContext['tenantAssignment']>>;
  issueEmployerCode?(input: z.input<typeof employerRequest>, signal: AbortSignal): Promise<Output<'issueLoginCode'>>;
  readonly staff?: StaffAccess;
  readonly issueGuestLink?: GuestLinkAccess;
  close(): void;
  logout(): Promise<void>;
}

const unavailable = () => new ApiError('UNAVAILABLE', 'pilot');
const denied = () => new ApiError('FORBIDDEN', 'pilot');
const expired = () => new ApiError('UNAUTHENTICATED', 'pilot');
const dutyPortals = new Set(['security', 'parking-valet', 'facilities', 'front-office', 'delivery-runner']);
const employerPath = '/_auth/tenant/employer-code';
const employerRequest = z.strictObject({
  operationId: z.uuid(), totp: z.string().regex(/^\d{8}$/), employmentId: z.uuid().optional(),
});

function employerAccess(actor: PilotContext) {
  return actor.portal === 'tenant' && actor.mfaVerified && actor.tenantAssignment?.level === 3 &&
    actor.tenantAssignment.assignment.resource === 'headrun' &&
    actor.authorities.filter(grant => tenantAdministrator(grant, actor.tenantAssignment?.assignment.approvedDomain)).length === 1 &&
    actor.authorities.every(grant => grant.principal === actor.authorities[0].principal);
}

async function request(path: string, options: RequestInit = {}) {
  const deadline = AbortSignal.timeout(15_000);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  try {
    signal.throwIfAborted();
    const response = await fetch(path, {
      ...options, mode: 'same-origin', credentials: 'same-origin', cache: 'no-store',
      redirect: 'error', referrerPolicy: 'no-referrer', signal,
    });
    if (response.redirected) throw unavailable();
    if (response.status === 401) throw expired();
    if (response.status === 403) throw denied();
    if (path === employerPath && response.status === 400) throw new ApiError('INVALID_INPUT', 'pilot');
    if (path === employerPath && response.status === 429) throw new ApiError('RATE_LIMITED', 'pilot');
    if (response.status !== 200 || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
      throw unavailable();
    }
    const body: unknown = await response.json();
    signal.throwIfAborted();
    return { body, headers: response.headers };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw unavailable();
  }
}

async function context(portal: string, signal?: AbortSignal, sessionId?: string) {
  const { body, headers } = await request('/_pilot/' + portalSlug(portal) + '/context', {
    signal, headers: sessionId ? { 'x-rmz-session-id': sessionId } : {},
  });
  const csrf = headers.get('x-csrf-token');
  if (!csrf || !/^[!-~]{1,512}$/.test(csrf) || csrf.includes(',')) throw denied();
  const actor = parseContext(portal, body);
  if (sessionId !== undefined && actor.sessionId !== sessionId) throw expired();
  return { actor, csrf };
}

function notices(portal: string) {
  try {
    if (typeof window !== 'undefined' && window.BroadcastChannel) {
      return new window.BroadcastChannel('rmz.pilot.' + portal);
    }
  } catch { /* Explicit revalidation and the server precondition still apply. */ }
}

// Retrying a stale logout never targets the next login. The host requires
// matching Origin, JSON, the HttpOnly cookie and this non-secret precondition.
export async function logoutPilot(portal: string, sessionId: string): Promise<void> {
  portalSlug(portal);
  if (!id.safeParse(sessionId).success) throw denied();
  const channel = notices(portal);
  try { channel?.postMessage(sessionId); }
  catch { /* Failure to signal another tab must not block remote revocation. */ }
  finally { channel?.close(); }
  const { body } = await request('/_auth/' + portal + '/logout', {
    method: 'POST', body: '{}', headers: { 'content-type': 'application/json', 'x-rmz-session-id': sessionId },
  });
  if (!body || typeof body !== 'object' || !('ok' in body) || body.ok !== true) throw unavailable();
}

export async function openPilotSession(portal: string, signal?: AbortSignal, sessionId?: string): Promise<PilotSession> {
  const { actor, csrf } = await context(portal, signal, sessionId);
  signal?.throwIfAborted();
  const generation = new AbortController();
  const clients = new Set<ApiClient>();
  const journals = new Set<BrowserJournal>();
  const issuanceIds = new Set<string>();
  const importCases = new Map<string, string>();
  let issuing = false;
  let dutyGrant: string | undefined;
  const visits = actor.visitor ? [actor.visitor] : actor.outstandingVisitor ?? [];
  const loginEnds = Date.parse(actor.expiresAt);
  const expires = visits.reduce((end, visit) => Math.min(end, visit.grantEndsAtMs, visit.sessionExpiresAtMs),
    loginEnds);
  const channel = notices(portal);
  const all = notices('all');
  let timer: ReturnType<typeof setTimeout>;
  if (channel) channel.onmessage = event => { if (event.data === actor.sessionId) close(); };
  if (all) all.onmessage = event => { if (event.data === 'lock') close(); };

  function close(reason?: typeof visitorRevision | typeof visitorUnavailable) {
    if (generation.signal.aborted) return;
    clearTimeout(timer);
    channel?.close();
    all?.close();
    generation.abort(reason);
    for (const journal of journals) journal.close();
    for (const api of clients) api.close();
    journals.clear();
    clients.clear();
    issuanceIds.clear();
    importCases.clear();
  }

  function expire() {
    if (portal !== 'visitor' || Date.now() >= loginEnds) return close();
    const remaining = actor.outstandingVisitor?.some(visit =>
      Date.now() < Math.min(visit.grantEndsAtMs, visit.sessionExpiresAtMs));
    close(remaining ? visitorRevision : visitorUnavailable);
  }

  function scheduleExpiry() {
    const remaining = expires - Date.now();
    if (remaining <= 0) return expire();
    timer = setTimeout(scheduleExpiry, Math.min(remaining, 86_400_000));
  }

  function check() {
    if (Date.now() >= expires) expire();
    if (generation.signal.aborted) throw expired();
  }

  function member(candidate: Authority) {
    check();
    const parsed = authority.safeParse(candidate);
    if (!parsed.success) throw denied();
    const verified = actor.authorities.find(item => item.grantId === parsed.data.grantId);
    if (!verified || JSON.stringify(verified) !== JSON.stringify(parsed.data)) throw denied();
    return verified;
  }

  async function verifiedContext(signal?: AbortSignal) {
    if (signal?.aborted || generation.signal.aborted) return;
    try {
      check();
      const current = await context(portal, signal ? AbortSignal.any([generation.signal, signal]) : generation.signal,
        actor.sessionId);
      check();
      if (signal?.aborted) return;
      if (current.csrf === csrf) {
        if (sameBinding(actor, current.actor)) return current.actor;
        if (portal === 'visitor') close(visitorRevision);
      }
    } catch (error) {
      // Cancelling one consumer's check does not retire other valid bindings.
      if (signal?.aborted) return;
      if (portal === 'visitor' && error instanceof ApiError && error.code === 'FORBIDDEN') close(visitorUnavailable);
    }
    close();
  }

  async function revalidate(signal?: AbortSignal) {
    return !!await verifiedContext(signal);
  }

  async function refreshTenantAssignment(signal: AbortSignal) {
    const current = await verifiedContext(signal);
    check();
    if (signal.aborted || !current?.tenantAssignment || !employerAccess(current)) throw denied();
    return current.tenantAssignment;
  }

  const headersFor = (grant: Authority) => ({ 'x-rmz-grant-id': grant.grantId, 'x-rmz-session-id': actor.sessionId });

  // These private host operations never submit employee data. The Tenant can
  // ask for help only. Acceptance requires a separate verified Admin session.
  async function reviewRequest(candidate: Authority, consumer: AbortSignal, role: 'site-admin' | 'tenant-admin',
    input?: { operation: 'importEmployees'; id: string } | { caseId: string }) {
    const signal = AbortSignal.any([generation.signal, consumer]);
    const grant = member(candidate);
    const tenant = role === 'tenant-admin';
    const permission = tenant ? operations.importEmployees.permission : operations.decideVerification.permission;
    if (portal !== (tenant ? 'tenant' : 'admin') || !actor.mfaVerified || grant.role !== role ||
        grant.resource !== grant.tenant || grant.shiftId || !grant.permissions.includes(permission) ||
        !await revalidate(signal)) throw denied();
    try {
      const { body } = await request('/_pilot/' + portal + '/import-reviews', {
        signal, headers: { ...headersFor(grant), ...(input && { 'content-type': 'application/json', 'x-csrf-token': csrf }) },
        ...(input && { method: 'POST', body: JSON.stringify(input) }),
      });
      if (!await revalidate(signal)) throw denied();
      signal.throwIfAborted();
      return body;
    } catch (error) {
      if (error instanceof ApiError && error.code === 'UNAUTHENTICATED') close();
      throw error;
    }
  }

  function trackCase(operationId: string, caseId?: string) {
    const previous = importCases.get(operationId);
    if ((previous && previous !== caseId) || operationId === caseId) throw unavailable();
    if (caseId) importCases.set(operationId, caseId);
  }

  const requestImportReview: NonNullable<PilotSession['requestImportReview']> = async (grant, id, signal) => {
    const input = importReview.request.parse({ operation: 'importEmployees', id });
    const result = importReview.requested.safeParse(await reviewRequest(grant, signal, 'tenant-admin', input));
    if (!result.success || result.data.id !== id) throw unavailable();
    trackCase(id, result.data.caseId);
    return { caseId: result.data.caseId };
  };
  const listImportReviews: NonNullable<PilotSession['listImportReviews']> = async (grant, signal) => {
    const result = importReview.queue.safeParse(await reviewRequest(grant, signal, 'site-admin'));
    if (!result.success) throw unavailable();
    return result.data;
  };
  const acceptImportReview: NonNullable<PilotSession['acceptImportReview']> = async (grant, caseId, signal) => {
    const input = importReview.handover.parse({ caseId });
    const result = importReview.handover.safeParse(await reviewRequest(grant, signal, 'site-admin', input));
    if (!result.success || result.data.caseId !== caseId) throw unavailable();
    return result.data;
  };

  const interaction = interactions(portal, generation.signal);
  function createClient(candidate: Authority): ApiClient {
    const grant = member(candidate);
    // Multiple duties may be offered before sign-in. Closing an API locally
    // never authorizes switching operators inside this session.
    if (dutyPortals.has(portal)) {
      if (dutyGrant && dutyGrant !== grant.grantId) throw denied();
      dutyGrant = grant.grantId;
    }
    const transport = createFetchTransport({
      mode: 'browser', csrfToken: async () => { check(); return csrf; },
      send: async (path, init) => {
        check();
        if (typeof path !== 'string' || !path.startsWith('/api/v1/')) throw denied();
        const headers = new Headers(init?.headers);
        for (const [key, value] of Object.entries(headersFor(grant))) headers.set(key, value);
        return fetch('/_pilot/' + portal + path, { ...init, headers });
      },
    });
    const source = createApiClient({ authority: grant, transport });
    const api: ApiClient = {
      async call(operation, input, options) {
        check();
        if (operation === 'issueLoginCode') throw denied();
        try {
          const result = await source.call(operation, input, options);
          check();
          if (!clients.has(api)) throw expired();
          if (grant.permissions.includes(operations.recordClientInteraction.permission)) interaction(source, operation);
          return result;
        } finally {
          // The SDK retires a 401 client even for an unconfirmed command.
          if (clients.has(api) && !source.matches(grant)) close();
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

  async function options(candidate: Authority, api: ApiClient): Promise<BrowserJournalOptions & { api: ApiClient }> {
    const grant = member(candidate);
    if (!clients.has(api) || !api.matches(grant)) throw denied();
    const installation = await recoveryKey(portal);
    check();
    return {
      api, authority: grant, ...installation, ttlMs: journalTtlMs,
      authorize: async (_, signal) => api.matches(grant) && await revalidate(signal) && api.matches(grant),
      async lookup(ref, signal): Promise<Resolution> {
        check();
        const query = new URLSearchParams({ operation: ref.operation, id: ref.id });
        const { body } = await request('/_pilot/' + portal + '/outcome?' + query, {
          signal, headers: headersFor(grant),
        }).catch(error => {
          if (error instanceof ApiError && error.code === 'UNAUTHENTICATED') close();
          throw error;
        });
        check();
        if (!body || typeof body !== 'object' || !('id' in body) || body.id !== ref.id ||
            !('operation' in body) || body.operation !== ref.operation || !('status' in body)) throw unavailable();
        if (portal === 'tenant' && ref.operation === 'importEmployees') {
          const result = importReview.outcome.safeParse(body);
          if (!result.success || !tenantAdministrator(grant, actor.tenantAssignment?.assignment.approvedDomain)) {
            throw unavailable();
          }
          trackCase(ref.id, result.data.caseId);
          return result.data;
        }
        const proof = { operation: ref.operation, id: ref.id };
        if (body.status === 'CONFIRMED' || body.status === 'PENDING' || body.status === 'REJECTED') {
          return { ...proof, status: body.status };
        }
        if (body.status === 'TRANSFERRED' && 'caseId' in body && typeof body.caseId === 'string' &&
            id.safeParse(body.caseId).success) return { ...proof, status: 'TRANSFERRED', caseId: body.caseId };
        throw unavailable();
      },
    };
  }

  function track(journal: BrowserJournal) {
    const stop = journal.close;
    journal.close = () => {
      journals.delete(journal);
      stop();
    };
    journals.add(journal);
    return journal;
  }

  async function journal(candidate: Authority, api: ApiClient) {
    return track(openBrowserJournal(await options(candidate, api)));
  }

  async function tenant(candidate: Authority) {
    if (portal !== 'tenant') throw denied();
    const api = createClient(candidate);
    try {
      const binding = bindTenantJournal(await options(candidate, api));
      track(binding.journal);
      return binding;
    } catch (error) {
      api.close();
      throw error;
    }
  }

  // One fresh MFA challenge per deliberate request. Only opaque operation IDs
  // live until retirement. Inputs and replies never enter a journal or cache.
  const issueEmployerCode: NonNullable<PilotSession['issueEmployerCode']> = async (input, signal) => {
    check();
    if (signal.aborted) throw expired();
    const parsed = employerRequest.safeParse(input);
    if (!parsed.success) throw new ApiError('INVALID_INPUT', 'pilot');
    if (!parsed.data.employmentId && actor.authorities[0].principal !== 'pilot-administrator') throw denied();
    const key = parsed.data.operationId.toLowerCase();
    if (issuanceIds.has(key)) throw new ApiError('IDEMPOTENCY_CONFLICT', 'pilot');
    if (issuing) throw new ApiError('CONFLICT', 'pilot');
    issuanceIds.add(key);
    issuing = true;
    try {
      // The tester is the only implicit target. A selected employment must
      // still be present in a fresh, same-session roster before consuming MFA.
      if (parsed.data.employmentId) {
        const { assignment } = await refreshTenantAssignment(signal);
        const matches = assignment.people.filter(person => person.id === parsed.data.employmentId);
        if (!assignment.approvedDomain || matches.length !== 1 || !matches[0].principal || !matches[0].codeEligible) {
          throw denied();
        }
      }
      const { body } = await request(employerPath, {
        method: 'POST', body: JSON.stringify(parsed.data), signal: AbortSignal.any([generation.signal, signal]),
        headers: { 'content-type': 'application/json', 'x-csrf-token': csrf, 'x-rmz-session-id': actor.sessionId },
      });
      check();
      const result = operations.issueLoginCode.output.safeParse(body);
      if (signal.aborted || !result.success || Date.parse(result.data.expiresAt) <= Date.now()) throw unavailable();
      return result.data;
    } catch (error) {
      if (error instanceof ApiError && error.code === 'UNAUTHENTICATED') {
        close();
        throw expired();
      }
      if (error instanceof ApiError && ['INVALID_INPUT', 'FORBIDDEN', 'RATE_LIMITED'].includes(error.code)) {
        throw new ApiError(error.code, 'pilot');
      }
      throw new ApiError('UNKNOWN_OUTCOME', 'pilot');
    } finally {
      issuing = false;
    }
  };

  scheduleExpiry();
  check();
  return Object.freeze({
    ...actor, signal: generation.signal, createClient, revalidate, journal, tenant, close,
    ...(employerAccess(actor) && { requestImportReview }),
    ...(portal === 'admin' && actor.mfaVerified && { listImportReviews, acceptImportReview }),
    ...(employerAccess(actor) && { issueEmployerCode, refreshTenantAssignment }),
    staff: createStaffAccess(actor, csrf, generation.signal, check),
    issueGuestLink: createGuestLinkAccess(actor, csrf, generation.signal, check),
    logout() {
      close();
      return logoutPilot(portal, actor.sessionId);
    },
  });
}
