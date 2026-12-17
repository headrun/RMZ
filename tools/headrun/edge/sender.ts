// Cloud Run only. The browser has neither a relay key nor a recipient setting.
import { Buffer } from 'node:buffer';
import type { PilotAuthOptions } from '../auth/index.ts';
import {
  activeRoute, companyRelay, failureHeader, headrunDomain, hmac, isStaffPortal, mailFailures, relay, serialize,
  signatureHeader, staffRelay, tenantRelay, validSecret, type RelayOptions,
} from './otp.ts';

function reasonFor(response: Response) {
  if (response.redirected) return 'RELAY_UNEXPECTED';
  switch (response.status) {
    case 400: return 'RELAY_INVALID';
    case 403: return 'RELAY_DENIED';
    case 409: return 'NONCE_REJECTED';
    case 424: return 'NONCE_UNAVAILABLE';
    case 502: {
      const value = response.headers.get(failureHeader);
      return mailFailures.find(reason => reason === value) ?? 'RELAY_UNCONFIRMED';
    }
    case 503: return 'RELAY_UNAVAILABLE';
    default: return 'RELAY_UNEXPECTED';
  }
}

export function createOtpSender(options: RelayOptions & { secret: string }): PilotAuthOptions['sendCode'] {
  const { secret, companyDomain, staffEnabled } = options;
  if (!validSecret(secret)) throw new Error('Invalid pilot relay key');
  if (companyDomain !== undefined && companyDomain !== headrunDomain) throw new Error('Invalid pilot company domain');
  if (staffEnabled === true && companyDomain !== headrunDomain) throw new Error('Missing staff company domain');
  const invitation = activeRoute(relay, options)!;
  const customer = activeRoute(companyRelay, options);
  const staff = activeRoute(staffRelay, options);
  const tenant = activeRoute(tenantRelay, options);
  if (options.firstAdministratorEmail !== undefined && !tenant) throw new Error('Invalid pilot first administrator');
  const transport = fetch;
  return async message => {
    let reason: ReturnType<typeof reasonFor> | 'REQUEST_INVALID' | 'TRANSPORT_FAILED' = 'REQUEST_INVALID';
    try {
      const { to, portal, code, expiresInMinutes, staffGrantId } = message;
      const route = to === invitation.invited ? invitation : portal === 'customer' ? customer
        : portal === 'tenant' ? tenant : isStaffPortal(portal) ? staff : undefined;
      if (!route) throw new Error();
      const expected = ['to', 'portal', 'code', 'expiresInMinutes'];
      if (route.endpoint === staffRelay) expected.push('staffGrantId');
      if (Object.keys(message).length !== expected.length || !expected.every(field => Object.hasOwn(message, field)))
        throw new Error();
      const body = serialize({ portal, code, expiresInMinutes, to, staffGrantId, issued: Date.now(),
        nonce: crypto.randomUUID() }, route);
      const { key, data } = await hmac(secret, route, body);
      const signature = Buffer.from(await crypto.subtle.sign('HMAC', key, data)).toString('hex');
      reason = 'TRANSPORT_FAILED';
      const response = await transport(route.endpoint, {
        method: 'POST', body, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10_000),
        headers: { 'content-type': 'application/json', [signatureHeader]: signature },
      });
      if (response.status === 204 && !response.redirected) return;
      reason = reasonFor(response);
    } catch {
      // Preserve only the fixed stage. Errors can contain private mail data.
    }
    console.error(JSON.stringify({ severity: 'ERROR', message: 'PILOT_OTP_' + reason }));
    // A lost acknowledgement never authorises sending the same code again.
    throw new Error('Pilot code delivery unconfirmed');
  };
}
