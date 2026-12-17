import { KeyObject, sign, verify } from 'node:crypto';
import { id } from '@rmz/contracts/core';
import { AuthError, bindingSchema, checkGrant, type GrantBinding, type GrantRecord } from './grant.ts';

const maximumLifetimeSeconds = 300;

interface Realm {
  issuer: string;
  audience: string;
  now?: () => number;
}

/** Use whole-second boundaries in epoch milliseconds. Old keys can verify
 * during a rotation overlap, but must stop signing at signUntilMs. */
interface KeyWindow {
  kid: string;
  notBeforeMs: number;
  signUntilMs: number;
  verifyUntilMs: number;
}

export interface VerificationKey extends KeyWindow {
  publicKey: KeyObject;
}

export interface TokenIssuerOptions extends Realm {
  key: KeyWindow & { privateKey: KeyObject };
  ttlSeconds?: number;
}

function validateRealm(issuer: string, audience: string) {
  if (![issuer, audience].every(value => typeof value === 'string' && /^[!-~]{1,256}$/.test(value))) {
    throw new TypeError('Invalid token issuer or audience');
  }
}

function validateKey(window: KeyWindow, key: KeyObject, type: 'private' | 'public') {
  const { kid, notBeforeMs, signUntilMs, verifyUntilMs } = window;
  if (!id.safeParse(kid).success || !(key instanceof KeyObject)
    || key.type !== type || key.asymmetricKeyType !== 'ed25519'
    || ![notBeforeMs, signUntilMs, verifyUntilMs].every(t => Number.isSafeInteger(t) && t >= 0 && t % 1000 === 0)
    || notBeforeMs >= signUntilMs || signUntilMs > verifyUntilMs) {
    throw new TypeError('Invalid Ed25519 key or key window');
  }
}

export function clock(now: () => number): number {
  const ms = now();
  if (!Number.isSafeInteger(ms) || ms < 0) throw new AuthError('UNAVAILABLE');
  return ms;
}

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

// A closed JWS profile. Only exact precomputed protected headers are accepted.
// There is no caller-selected algorithm, key URL or unprotected metadata.
function header(kid: string): string {
  return encode({ alg: 'EdDSA', typ: 'rmz-access+jwt', kid });
}

function payload(iss: string, aud: string, iat: number, exp: number, binding: GrantBinding): string {
  const { principal: sub, ...grant } = binding;
  return encode({ iss, aud, iat, exp, sub, grant });
}

/** Identity only. Supply a freshly authenticated grant from the active writer.
 * The gateway requires only public keys, never this issuer or a private key. */
export function createTokenIssuer({ issuer, audience, key, ttlSeconds = maximumLifetimeSeconds, now = Date.now }: TokenIssuerOptions) {
  validateRealm(issuer, audience);
  validateKey(key, key.privateKey, 'private');
  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > maximumLifetimeSeconds) {
    throw new TypeError('Invalid access token lifetime');
  }
  const { kid, privateKey, notBeforeMs, signUntilMs, verifyUntilMs } = key;
  return (record: GrantRecord): string => {
    const time = clock(now);
    if (time < notBeforeMs || time >= signUntilMs) throw new AuthError('UNAVAILABLE');
    const { permissions: _permissions, ...binding } = checkGrant(record, time);
    const iat = Math.floor(time / 1000);
    const cutoff = Math.min(verifyUntilMs, record.sessionExpiresAtMs, record.grantEndsAtMs ?? Infinity);
    const exp = Math.min(iat + ttlSeconds, Math.floor(cutoff / 1000));
    if (exp <= iat) throw new AuthError('UNAUTHENTICATED');
    const body = header(kid) + '.' + payload(issuer, audience, iat, exp, binding);
    return body + '.' + sign(null, Buffer.from(body), privateKey).toString('base64url');
  };
}

function keyring(keys: readonly VerificationKey[]) {
  const ring = new Map<string, VerificationKey>();
  for (const key of keys) {
    validateKey(key, key.publicKey, 'public');
    const name = header(key.kid);
    if (ring.has(name)) throw new TypeError('Duplicate verification key identifier');
    ring.set(name, { ...key });
  }
  return ring;
}

export function credentialReader({ issuer, audience }: Realm, initial: readonly VerificationKey[]) {
  validateRealm(issuer, audience);
  let keys = keyring(initial);
  return {
    // Replace as one validated set. An empty ring immediately retires every key.
    replaceKeys(next: readonly VerificationKey[]) {
      keys = keyring(next);
    },
    read(token: string, nowMs: number) {
      const invalid = new AuthError('UNAUTHENTICATED');
      if (typeof token !== 'string' || token.length > 4096) throw invalid;
      const parts = token.split('.');
      const [head, data, signature] = parts;
      const key = keys.get(head);
      if (!key || parts.length !== 3 || !/^[A-Za-z0-9_-]{86}$/.test(signature)) throw invalid;
      const bytes = Buffer.from(signature, 'base64url');
      if (bytes.toString('base64url') !== signature
        || !verify(null, Buffer.from(head + '.' + data), key.publicKey, bytes)) throw invalid;

      try {
        const { iss, aud, iat, exp, sub, grant } = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
        if (iss !== issuer || aud !== audience || !Number.isSafeInteger(iat) || iat < 0
          || !Number.isSafeInteger(exp) || exp <= iat || exp - iat > maximumLifetimeSeconds) throw invalid;
        const binding = Object.freeze(bindingSchema.parse({ ...grant, principal: sub }));
        // Reject aliases, duplicate fields, unknown claims and noncanonical encoding.
        if (payload(iss, aud, iat, exp, binding) !== data) throw invalid;
        const assertCurrent = (time: number) => {
          const active = keys.get(head);
          if (!active || !active.publicKey.equals(key.publicKey)
            || iat * 1000 < active.notBeforeMs || iat * 1000 >= active.signUntilMs
            || time < iat * 1000 || time >= exp * 1000 || time >= active.verifyUntilMs) throw invalid;
        };
        assertCurrent(nowMs);
        return { binding, assertCurrent };
      } catch {
        throw invalid;
      }
    },
  };
}
