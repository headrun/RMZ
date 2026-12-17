import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const token = () => randomBytes(32).toString('base64url');
type Kind = 'challenge' | 'session' | `employer:${string}`;

// The ciphertext holds only an HMAC routing subject and a fresh 256-bit
// browser secret. Key separation binds the host, campus, portal and purpose.
// The subject is never accepted from the form, a URL or a forwarded header.
export function cookieRouter(invitation: string, enabled: (portal: string) => boolean,
  key: (portal: string, kind: Kind) => Buffer) {
  function seal(portal: string, kind: Kind, subject: string, secret: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key(portal, kind), iv);
    const route = subject === invitation ? Buffer.alloc(32) : Buffer.from(subject.slice(subject.indexOf('-') + 1), 'hex');
    return Buffer.concat([iv, cipher.update(route), cipher.update(Buffer.from(secret, 'base64url')),
      cipher.final(), cipher.getAuthTag()]).toString('base64url');
  }

  function open(portal: string, kind: Kind, value?: string) {
    if (!value) return;
    if (/^[\w-]{43}$/.test(value)) return { subject: invitation, secret: value };
    if (!enabled(portal) || !/^[\w-]{123}$/.test(value)) return;
    const bytes = Buffer.from(value, 'base64url');
    if (bytes.toString('base64url') !== value) return;
    try {
      const decipher = createDecipheriv('aes-256-gcm', key(portal, kind), bytes.subarray(0, 12));
      decipher.setAuthTag(bytes.subarray(76));
      const data = Buffer.concat([decipher.update(bytes.subarray(12, 76)), decipher.final()]);
      const route = data.subarray(0, 32);
      return {
        subject: route.some(Boolean) ? (portal === 'tenant' ? 'tenant-' : 'member-') + route.toString('hex') : invitation,
        secret: data.subarray(32).toString('base64url'),
      };
    } catch { return; }
  }

  function challenge(portal: string, subject: string, previous?: string) {
    const pending = open(portal, 'challenge', previous);
    const secret = pending?.subject === subject ? pending.secret : token();
    // Ineligible, throttled and eligible requests have the same cookie shape.
    // Only a throttled retry in the same browser may retain an earlier proof.
    const browser = enabled(portal) ? seal(portal, 'challenge', subject, secret) : secret;
    return { browser, secret };
  }

  function session(portal: string, subject: string) {
    const secret = token();
    return subject === invitation ? secret : seal(portal, 'session', subject, secret);
  }

  // A code is redeemable without an email. The issuer's single-use budget
  // stores an authenticated route, bound to that exact credential by its key.
  function codeRoute(code: string, subject: string, principal: string, revision: number) {
    const data = Buffer.alloc(32);
    Buffer.from(principal.replaceAll('-', ''), 'hex').copy(data);
    data.writeUInt32BE(revision, 16);
    return seal('customer', `employer:${code}`, subject, data.toString('base64url'));
  }

  function codeTarget(code: string, route: string) {
    const value = open('customer', `employer:${code}`, route);
    if (!value || value.subject === invitation) return;
    const bytes = Buffer.from(value.secret, 'base64url');
    const principal = bytes.subarray(0, 16).toString('hex').replace(
      /^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
    return { principal, subject: value.subject, revision: bytes.readUInt32BE(16) };
  }

  return { open, challenge, session, codeTarget, codeRoute };
}
