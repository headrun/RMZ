import { randomBytes, timingSafeEqual } from 'node:crypto';
import { AuthError } from '@rmz/auth-rbac';
import type { Output } from '@rmz/contracts';
import { domain } from '@rmz/contracts/identity-and-tenancy';
import { ServiceError, type GatewayCall } from '@rmz/service-runtime';
import type { FastifyReply, FastifyRequest } from 'fastify';

export interface BrowserSessions {
  /** Exact, trusted application origin. Never derive this from forwarding headers. */
  origin: string;
  /** Verify the pre-session CSRF challenge before requesting or exchanging a proof. */
  verifyBootstrap(csrfToken: string, session?: string): Promise<boolean>;
  /** Resolve an opaque HttpOnly cookie server-side. Validate session-bound CSRF on POST. */
  resolveSession(session: string, csrfToken?: string): Promise<string | undefined>;
}

export interface BrowserAttachment {
  completion: {
    tenant: string;
    campus: string;
    correlationId: string;
    operationId: string;
    result: Extract<Output<'verifySignIn'>['result'], { state: 'SIGNED_IN' }>;
  };
  previousSession?: string;
  session: string;
  csrfToken: string;
}

export interface DeploymentBrowser extends BrowserSessions {
  /** Atomically consume the matching post-commit Identity handoff and rotate the old binding. */
  attachSession(binding: BrowserAttachment, signal: AbortSignal): Promise<boolean>;
  /** Invalidate the browser binding on this origin, independently of Identity revocation. */
  clearSession(session: string, signal: AbortSignal): Promise<boolean>;
}

export interface SelectedBrowser {
  provider: BrowserSessions;
  binding?: DeploymentBrowser;
}

export function browserHosts(config?: DeploymentBrowser | readonly DeploymentBrowser[]) {
  const hosts = new Map<string, SelectedBrowser>();
  if (config === undefined) return hosts;
  const origins: readonly DeploymentBrowser[] = Array.isArray(config) ? config : [config];
  for (const browser of origins) {
    const url = URL.parse(browser?.origin);
    if (!url || url.protocol !== 'https:' || url.origin !== browser.origin || hosts.has(url.host)
      || ![browser.attachSession, browser.clearSession, browser.resolveSession, browser.verifyBootstrap]
        .every(fn => typeof fn === 'function')) throw new TypeError('Invalid browser session configuration');
    hosts.set(url.host, { provider: browser, binding: browser });
  }
  return hosts;
}

const sessionName = '__Host-rmz-session';
const csrfName = '__Host-rmz-csrf';
const opaque = /^[A-Za-z0-9_-]{43}$/;

function readCookie(cookie: string, name: string): string | undefined {
  const matches = cookie.split(';').map(part => part.trim())
    .filter(part => part.startsWith(name + '='));
  if (matches.length === 0) return undefined;
  const value = matches[0].slice(name.length + 1);
  if (matches.length !== 1 || !/^[A-Za-z0-9._~-]{1,512}$/.test(value)) {
    throw new AuthError('UNAUTHENTICATED');
  }
  return value;
}

interface Credentials {
  token?: string;
  browser?: DeploymentBrowser;
  session?: string;
}

export async function credentials(
  request: FastifyRequest, selected: SelectedBrowser | undefined, bootstrap: boolean,
): Promise<Credentials> {
  const { provider: browser, binding } = selected ?? {};
  const { authorization, cookie, origin, 'x-csrf-token': csrf, 'sec-fetch-site': site } = request.headers;
  if (cookie !== undefined || origin !== undefined || csrf !== undefined || site !== undefined) {
    const command = request.method === 'POST';
    if (!browser || authorization !== undefined || (site !== undefined && site !== 'same-origin')
      || ((command || origin !== undefined) && origin !== browser.origin)) throw new AuthError('FORBIDDEN');
    if (command && (typeof csrf !== 'string' || !/^[!-~]{1,512}$/.test(csrf) || csrf.includes(','))) {
      throw new AuthError('FORBIDDEN');
    }
    const session = readCookie(cookie ?? '', sessionName);
    if (binding && session && !opaque.test(session)) throw new AuthError('UNAUTHENTICATED');
    if (bootstrap) {
      if (typeof csrf !== 'string' || await browser.verifyBootstrap(csrf, session) !== true) {
        throw new AuthError('FORBIDDEN');
      }
      return { browser: binding, session };
    }
    if (!session) throw new AuthError('UNAUTHENTICATED');
    if (binding && command) {
      const echo = readCookie(cookie ?? '', csrfName);
      if (!echo || !opaque.test(echo) || typeof csrf !== 'string' || !opaque.test(csrf)
        || !timingSafeEqual(Buffer.from(echo), Buffer.from(csrf))) throw new AuthError('FORBIDDEN');
    }
    const token = await browser.resolveSession(session, command && typeof csrf === 'string' ? csrf : undefined);
    if (!token) throw new AuthError('UNAUTHENTICATED');
    return { token, browser: binding, session };
  }
  if (bootstrap && authorization === undefined) return {};
  const token = /^Bearer ([A-Za-z0-9._~+/-]{1,8192}={0,2})$/i.exec(authorization ?? '')?.[1];
  if (!token || bootstrap) throw new AuthError('UNAUTHENTICATED');
  return { token };
}

function cookies(reply: FastifyReply, session = '', csrfToken = '', age = 0) {
  const flags = '; Secure; SameSite=Strict; Path=/; Max-Age=' + age;
  reply.header('set-cookie', [
    sessionName + '=' + session + '; HttpOnly' + flags,
    csrfName + '=' + csrfToken + flags,
  ]);
}

export async function detachBrowser(
  { browser, session }: Credentials, call: GatewayCall, reply: FastifyReply, signal: AbortSignal,
) {
  if (!browser || !session || call.operation !== 'revokeIdentitySession'
    || call.authority?.sessionId !== call.input.id) return;
  // Local sign-out is final even if the upstream revocation result is lost.
  cookies(reply);
  if (await browser.clearSession(session, signal) !== true) throw new ServiceError('UNAVAILABLE');
}

export async function attachBrowser(
  { browser, session: previousSession }: Credentials, call: GatewayCall,
  output: unknown, reply: FastifyReply, signal: AbortSignal,
) {
  if (!browser || call.operation !== 'verifySignIn') return;
  const { result } = domain.operations.verifySignIn.output.parse(output);
  if (result.state !== 'SIGNED_IN') return;
  const { tenant, campus, correlationId, operationId } = call;
  const deadline = Date.parse(result.expiresAt);
  if (!operationId || !(deadline > Date.now())) throw new ServiceError('UNKNOWN_OUTCOME');
  const session = randomBytes(32).toString('base64url');
  const csrfToken = randomBytes(32).toString('base64url');
  try {
    const attached = await browser.attachSession({
      completion: { tenant, campus, correlationId, operationId, result },
      session, csrfToken, previousSession,
    }, signal);
    signal.throwIfAborted();
    const age = Math.floor((deadline - Date.now()) / 1000);
    if (attached !== true || age < 1) throw new Error('Session unavailable');
    cookies(reply, session, csrfToken, age);
  } catch {
    throw new ServiceError('UNKNOWN_OUTCOME');
  }
}
