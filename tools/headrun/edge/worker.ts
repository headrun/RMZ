import {
  activeRoute, failureHeader, headrunDomain, hmac, host, isStaffPortal, parseDelivery, portals, signatureHeader,
  tenantRelay, validSecret, type MailFailure, type RelayOptions,
} from './otp.ts';

interface Services extends RelayOptions {
  origin: string;
  originSecret: string;
  relaySecret: string;
  authMaintenance?: boolean;
  claim(nonce: string, issued: number): Promise<boolean>;
  send?(message: { from: string; to: string; subject: string; text: string; html: string }): Promise<{ messageId: string }>;
  cookies(headers: Headers): string[];
}

function respond(status: number, headers = new Headers(), body: ReadableStream<Uint8Array> | null = null) {
  headers.set('cache-control', 'private, no-store');
  headers.set('cdn-cache-control', 'no-store');
  headers.set('strict-transport-security', 'max-age=31536000');
  headers.set('referrer-policy', 'no-referrer');
  headers.set('x-content-type-options', 'nosniff');
  headers.set('x-frame-options', 'DENY');
  headers.set('x-robots-tag', 'noindex, nofollow, noarchive');
  return new Response(body, { status, headers });
}

async function readBounded(request: Request, limit: number) {
  // Do not trust Content-Length, including for chunked uploads.
  if (!request.body) return;
  const reader = request.body.getReader();
  const bytes = new Uint8Array(limit);
  let n = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (n + value.length > bytes.length) {
      await reader.cancel();
      return;
    }
    bytes.set(value, n);
    n += value.length;
  }
  return bytes.subarray(0, n);
}

function mailFailure(reason: MailFailure) {
  return respond(502, new Headers({ [failureHeader]: reason }));
}

function classify(error: unknown): MailFailure {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  switch (code) {
    case 'E_RECIPIENT_PLAN_RESTRICTED': return 'MAIL_PLAN_RESTRICTED';
    case 'E_RECIPIENT_NOT_ALLOWED': return 'MAIL_RECIPIENT_NOT_ALLOWED';
    case 'E_EMAIL_SENDING_NOT_READY':
    case 'E_SENDER_DOMAIN_NOT_AVAILABLE':
    case 'E_SENDER_DOMAIN_NOT_CONFIGURED':
    case 'E_SENDER_NOT_VERIFIED': return 'MAIL_SENDER_NOT_READY';
    case 'E_RECIPIENT_SUPPRESSED': return 'MAIL_SUPPRESSED';
    case 'E_DAILY_LIMIT_EXCEEDED':
    case 'E_RATE_LIMIT_EXCEEDED': return 'MAIL_QUOTA';
    case 'E_ACCOUNT_SUSPENDED': return 'MAIL_SUSPENDED';
    default: return 'MAIL_PROVIDER_ERROR';
  }
}

async function deliver(request: Request, services: Services) {
  const route = activeRoute(request.url, services);
  const signature = request.headers.get(signatureHeader);
  if (!route || request.method !== 'POST' || request.headers.has('origin')
    || request.headers.has('cookie') || request.headers.has('content-encoding')
    || request.headers.get('content-type') !== 'application/json'
    || !signature || !/^[a-f0-9]{64}$/.test(signature)) return respond(403);
  const bytes = await readBounded(request, 256);
  if (!bytes?.length || bytes.some(byte => byte > 127)) return respond(400);
  const body = new TextDecoder().decode(bytes);
  const { key, data } = await hmac(services.relaySecret, route, body);
  const mac = Uint8Array.from(signature.match(/../g)!, pair => parseInt(pair, 16));
  if (!await crypto.subtle.verify('HMAC', key, mac, data)) return respond(403);
  let message: ReturnType<typeof parseDelivery>;
  try {
    message = parseDelivery(body, route);
  } catch {
    return respond(400);
  }
  try {
    if (!await services.claim(message.nonce, message.issued)) return respond(409);
  } catch {
    // A failed dependency cannot prove a nonce claim. Do not expose any
    // provider status or attempt a send if the replay store is unavailable.
    return respond(424);
  }
  if (!services.send) return mailFailure('MAIL_BINDING_UNAVAILABLE');
  const { portal, code } = message;
  const copy = 'This code expires in 5 minutes. Do not share it. If you did not request it, ignore this email.';
  try {
    const result = await services.send({
      to: message.to, from: 'login@rmz-mail.headrun.ai',
      subject: 'Your RMZ Campus pilot code',
      text: `Your code for the Headrun pilot (${portal}) is ${code}.\n\n${copy}`,
      html: `<p>Your code for the Headrun pilot (${portal}) is <strong>${code}</strong>.</p><p>${copy}</p>`,
    });
    return typeof result?.messageId === 'string' && result.messageId.trim()
      ? respond(204) : mailFailure('MAIL_UNCONFIRMED');
  } catch (error) {
    return mailFailure(classify(error));
  }
}

const requestHeaders = [
  'accept', 'content-type', 'origin', 'sec-fetch-site', 'if-none-match', 'x-csrf-token',
  'x-correlation-id', 'x-tenant-id', 'x-campus-id', 'x-rmz-session-id', 'x-rmz-grant-id', 'idempotency-key',
];
const responseHeaders = [
  'content-type', 'content-encoding', 'content-security-policy', 'cross-origin-opener-policy',
  'cross-origin-resource-policy', 'permissions-policy', 'etag', 'retry-after', 'x-correlation-id', 'x-csrf-token',
];

function select(headers: Headers, names: string[]) {
  const filtered = new Headers();
  for (const name of names) {
    const value = headers.get(name);
    if (value !== null) filtered.set(name, value);
  }
  return filtered;
}

const cookie = /^__Host-rmz-(challenge|session)-([a-z-]+)=([\w-]{43}|[\w-]{123}|)$/;
function pilotCookie(pair: string, services: Services) {
  const match = cookie.exec(pair);
  if (!match || !portals.some(portal => portal === match[2])) return;
  if (match[3].length !== 123) return match;
  // The single-use visitor link issues a session without a mail challenge.
  if (match[2] === 'visitor' && match[1] === 'session') return match;
  if (match[2] === 'tenant' && activeRoute(tenantRelay, services)) return match;
  if (services.companyDomain === headrunDomain && (match[2] === 'customer'
    || (services.staffEnabled === true && isStaffPortal(match[2])))) return match;
}

function protectedCookie(value: string, services: Services) {
  const [pair, ...attributes] = value.split(';').map(part => part.trim());
  const match = pilotCookie(pair, services);
  if (!match) throw new Error('Unexpected cookie');
  const age = match[3] ? (match[1] === 'challenge' ? 300 : 28_800) : 0;
  const required = ['Path=/', 'HttpOnly', 'SameSite=Strict', 'Secure', 'Max-Age=' + age];
  if (required.length !== attributes.length || !required.every(part => attributes.includes(part)))
    throw new Error('Unsafe cookie');
  return value;
}

// Compare a separate path so encoded letters, separators, path parameters
// and dot segments cannot bypass the pause. Never rewrite forwarded paths.
function signInAction(pathname: string) {
  const decoded = pathname.replace(/%(?:25)*([a-f\d]{2})/gi,
    (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  const parts: string[] = [];
  for (const segment of decoded.toLowerCase().split(/[?#]/, 1)[0].split(/[/\\]/)) {
    const name = segment.split(';', 1)[0];
    if (!name || name === '.') continue;
    if (name === '..') parts.pop();
    else parts.push(name);
  }
  if (parts.length !== 3) return false;
  const [scope, portal, action] = parts;
  if (scope === '_auth') return action === 'request' || action === 'verify'
    || (portal === 'customer' && action === 'employer-code');
  return scope === '_pilot' && portal === 'visitor' && action === 'redeem';
}

async function proxy(request: Request, url: URL, services: Services) {
  if (!['GET', 'HEAD', 'POST'].includes(request.method) || request.headers.has('upgrade')) return respond(405);
  if (services.authMaintenance === true && request.method === 'POST' && signInAction(url.pathname)) {
    const paused = Response.json({ ok: false }, { headers: { 'retry-after': '30' } });
    return respond(503, paused.headers, paused.body);
  }
  if (!/^https:\/\/[a-z\d-]+(?:\.[a-z\d-]+)*\.run\.app\/?$/.test(services.origin)) return respond(503);
  // Assign path and search independently so a network-path reference, e.g.
  // //other.host, can never change where the origin secret is sent.
  const upstream = new URL(services.origin);
  upstream.pathname = url.pathname;
  upstream.search = url.search;
  const headers = select(request.headers, requestHeaders);
  const cookies = request.headers.get('cookie')?.split(';').map(value => value.trim())
    .filter(pair => pilotCookie(pair, services));
  if (cookies?.length) headers.set('cookie', cookies.join('; '));
  let body: BodyInit | null = request.body;
  if (/^\/_pilot\/[^/]+\/media(?:\/|$)/.test(url.pathname)) {
    const media = /^\/_pilot\/(customer|facilities|tenant)\/media\/(upload|read)$/.exec(url.pathname);
    if (!media || url.search || request.headers.get('origin') !== host) return respond(403);
    if (request.method !== 'POST') return respond(405);
    if (request.headers.has('content-encoding')
      || headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return respond(415);
    // Check the actual byte count even if the caller supplies a smaller length.
    // The host still authenticates the session, grant, CSRF token and resource.
    const limit = media[2] === 'upload' ? 2_800_000 : 512;
    const length = request.headers.get('content-length');
    if (length && (!/^\d+$/.test(length) || Number(length) > limit)) return respond(413);
    if (!body) return respond(400);
    const bytes = await readBounded(request, length ? Number(length) : limit);
    if (!bytes) return respond(413);
    body = bytes;
  }
  const ip = request.headers.get('cf-connecting-ip');
  if (ip && /^[\da-f:.]{2,45}$/i.test(ip)) headers.set('x-rmz-client-ip', ip);
  headers.set('x-rmz-origin-secret', services.originSecret);
  const response = await fetch(upstream.href, {
    method: request.method, headers, body, redirect: 'manual', cache: 'no-store',
  });
  const output = select(response.headers, responseHeaders);
  const location = response.headers.get('location');
  if (location) {
    const destination = new URL(location, host + url.pathname + url.search);
    if (destination.origin !== host || destination.username || destination.password) return respond(502);
    output.set('location', destination.href);
  }
  for (const value of services.cookies(response.headers)) output.append('set-cookie', protectedCookie(value, services));
  return respond(response.status, output, response.body);
}

export async function handleRequest(request: Request, services: Services): Promise<Response> {
  try {
    const url = new URL(request.url);
    if (url.host !== 'rmz.headrun.ai' || url.username || url.password) return respond(403);
    if (url.protocol !== 'https:') {
      if (url.protocol !== 'http:' || !['GET', 'HEAD'].includes(request.method)) return respond(403);
      url.protocol = 'https:';
      return respond(308, new Headers({ location: url.href }));
    }
    if (!validSecret(services.originSecret) || !validSecret(services.relaySecret)
      || services.originSecret === services.relaySecret) return respond(503);
    if (url.pathname === '/_relay' || url.pathname.startsWith('/_relay/')) return await deliver(request, services);
    return await proxy(request, url, services);
  } catch {
    // Keep all provider errors, credentials and request details out of logs and replies.
    return respond(502);
  }
}
