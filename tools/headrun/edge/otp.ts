export const host = 'https://rmz.headrun.ai';
export const relay = `${host}/_relay/otp` as const;
export const companyRelay = `${host}/_relay/customer-otp` as const;
export const staffRelay = `${host}/_relay/staff-otp` as const;
export const tenantRelay = `${host}/_relay/tenant-otp` as const;
export const headrunDomain = 'headrun.com';
export const signatureHeader = 'x-rmz-otp-signature';
export const failureHeader = 'x-rmz-relay-failure';
// Only these constants may cross the authenticated relay boundary. Never
// forward provider error text, identifiers or arbitrary response headers.
export const mailFailures = [
  'MAIL_PLAN_RESTRICTED', 'MAIL_RECIPIENT_NOT_ALLOWED', 'MAIL_SENDER_NOT_READY',
  'MAIL_SUPPRESSED', 'MAIL_QUOTA', 'MAIL_SUSPENDED', 'MAIL_BINDING_UNAVAILABLE',
  'MAIL_UNCONFIRMED', 'MAIL_PROVIDER_ERROR',
] as const;
export type MailFailure = typeof mailFailures[number];
export const portals = [
  'customer', 'security', 'parking-valet', 'delivery-runner', 'facilities',
  'front-office', 'admin', 'tenant', 'partner', 'visitor',
] as const;
const staffPortals = ['security', 'parking-valet', 'delivery-runner', 'facilities', 'front-office', 'partner'] as const;
export function isStaffPortal(portal: string): portal is typeof staffPortals[number] {
  return staffPortals.some(slug => slug === portal);
}

export function validSecret(value: string) {
  return typeof value === 'string' && /^(?:[a-f\d]{64}|[\w-]{43}|[\w+/]{43}=)$/i.test(value);
}

export function tester(value: string): string {
  const address = value.trim().toLowerCase();
  if (address.length > 254 || !/^[a-z0-9_+.-]+@[a-z0-9.-]+\.[a-z]{2,63}$/.test(address))
    throw new Error('Invalid pilot tester');
  return address;
}

// The authorising service normalises an address before issuing a challenge.
// Do not rewrite any part of the signed mailbox at the transport boundary.
export function isCompanyRecipient(value: unknown): value is string {
  if (typeof value !== 'string' || !value.endsWith('@' + headrunDomain)) return false;
  const local = value.slice(0, -headrunDomain.length - 1);
  return local.length <= 64 && /^[a-z0-9_+-]+(?:\.[a-z0-9_+-]+)*$/.test(local);
}

export interface RelayOptions {
  email: string;
  companyDomain?: string;
  staffEnabled?: boolean;
  firstAdministratorEmail?: string;
}

type Route = {
  invited: string;
} & (
  | { endpoint: typeof relay | typeof tenantRelay; recipient: string }
  | { endpoint: typeof companyRelay | typeof staffRelay }
);

// Both ends enforce the same deployment policy. A URL alone cannot select an
// arbitrary mailbox or promote a company login to an administrator challenge.
export function activeRoute(endpoint: string, options: RelayOptions): Route | undefined {
  const invited = tester(options.email);
  if (endpoint === relay) return { endpoint, invited, recipient: invited };
  if (options.companyDomain !== headrunDomain) return;
  if (endpoint === companyRelay || (endpoint === staffRelay && options.staffEnabled === true))
    return { endpoint, invited };
  const recipient = options.firstAdministratorEmail;
  if (endpoint === tenantRelay && isCompanyRecipient(recipient) && recipient !== invited)
    return { endpoint, invited, recipient };
}

export function isFresh(issued: number, now: number) {
  return Number.isSafeInteger(issued) && issued >= now - 30_000 && issued <= now + 5_000;
}

export type Otp = { portal: string; code: string; expiresInMinutes: number; issued: number; nonce: string };
type AddressedOtp = Otp & { to: string; staffGrantId?: string };

function canonical({ portal, code, expiresInMinutes, issued, nonce }: Otp) {
  if (!portals.some(slug => slug === portal) || typeof code !== 'string' || !/^\d{6}$/.test(code)
    || expiresInMinutes !== 5 || !isFresh(issued, Date.now())
    || typeof nonce !== 'string' || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(nonce))
    throw new Error('Invalid pilot code message');
  // Exactly one encoding, with no alternate or duplicate JSON properties.
  return { portal, code, expiresInMinutes, issued, nonce };
}

export function serialize(message: AddressedOtp, route: Route) {
  const otp = canonical(message);
  const { to, staffGrantId } = message;
  if ('recipient' in route) {
    if (to !== route.recipient || staffGrantId !== undefined || (route.endpoint === tenantRelay && otp.portal !== 'tenant'))
      throw new Error('Invalid invitation delivery');
    return JSON.stringify(otp);
  }
  if (!isCompanyRecipient(to) || to === route.invited)
    throw new Error('Invalid company delivery');
  if (route.endpoint === staffRelay) {
    if (!isStaffPortal(otp.portal) || typeof staffGrantId !== 'string' || !/^staff-[a-f0-9]{64}$/.test(staffGrantId))
      throw new Error('Invalid staff delivery');
    // A positional encoding keeps the longest staff envelope within the
    // existing 256-byte limit. Only the host can attest a current duty.
    return JSON.stringify([otp.portal, otp.code, otp.expiresInMinutes, otp.issued, otp.nonce, to, staffGrantId]);
  }
  if (otp.portal !== 'customer' || staffGrantId !== undefined) throw new Error('Invalid customer delivery');
  return JSON.stringify({ ...otp, to });
}

export function parseDelivery(body: string, route: Route): AddressedOtp {
  const raw = JSON.parse(body);
  let message: AddressedOtp = raw;
  if ('recipient' in route) message = { ...raw, to: route.recipient };
  if (route.endpoint === staffRelay) {
    if (!Array.isArray(raw) || raw.length !== 7) throw new Error('Invalid staff envelope');
    const [portal, code, expiresInMinutes, issued, nonce, to, staffGrantId] = raw;
    message = { portal, code, expiresInMinutes, issued, nonce, to, staffGrantId };
  }
  if (serialize(message, route) !== body) throw new Error('Invalid pilot envelope');
  return message;
}

const utf8 = new TextEncoder();

export async function hmac(secret: string, route: Route, body: string) {
  if (!validSecret(secret)) throw new Error('Invalid pilot relay key');
  const key = await crypto.subtle.importKey('raw', utf8.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  // Keep v1 byte-compatible with the previous server. The v2 MAC also binds
  // the scope, exact recipient and (for staff) host-authorised duty digest.
  const { endpoint, invited } = route;
  const scope = endpoint === relay
    ? ['rmz-headrun-otp-v1', 'POST', relay]
    : ['rmz-headrun-otp-v2', 'POST', endpoint, 'headrun', 'headrun-pilot',
      endpoint === companyRelay ? 'customer' : endpoint === staffRelay ? 'staff' : 'tenant', headrunDomain];
  if (route.endpoint === tenantRelay) scope.push(route.recipient);
  const data = utf8.encode([...scope, invited, body].join('\n'));
  return { key, data };
}
