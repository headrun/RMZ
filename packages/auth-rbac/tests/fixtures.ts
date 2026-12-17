import { generateKeyPairSync } from 'node:crypto';
import { type Authority } from '@rmz/contracts/core';
import { createAuthorizer, createTokenIssuer, type AuthorizerOptions, type GrantRecord } from '../src/index.ts';

export const epoch = Date.UTC(2026, 11, 16, 8);
export const permission = 'identity-and-tenancy.getIdentitySession';
export const request = { tenant: 'tenant-a', campus: 'campus-a', permission };
export const realm = { issuer: 'rmz-identity-test', audience: 'rmz-edge-test' };

export function keyPair(kid = 'key-1') {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const window = { kid, notBeforeMs: epoch - 60_000, signUntilMs: epoch + 600_000, verifyUntilMs: epoch + 900_000 };
  return { signing: { ...window, privateKey }, verification: { ...window, publicKey } };
}

export function grant(overrides: Partial<Authority> = {}): GrantRecord {
  return {
    authority: {
      principal: 'person-a', tenant: request.tenant, campus: request.campus,
      role: 'employee', resource: 'employment-a', sessionId: 'session-a',
      grantId: 'grant-a', grantVersion: 7, permissions: [permission], ...overrides,
    },
    sessionActive: true, grantActive: true, mfaVerified: false, level: 2,
    sessionExpiresAtMs: epoch + 3_600_000, grantStartsAtMs: epoch - 60_000,
  };
}

export function fixture() {
  const { signing, verification } = keyPair();
  const time = { current: epoch };
  const now = () => time.current;
  const current = grant();
  const issue = createTokenIssuer({ ...realm, key: signing, now });
  const token = issue(current);
  const verifier = (overrides: Partial<AuthorizerOptions> = {}) => createAuthorizer({
    ...realm, keys: [verification], writer: async () => current, now, ...overrides,
  });
  return { current, signing, verification, time, now, token, issue, verifier };
}
