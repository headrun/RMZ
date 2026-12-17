import { generateKeyPairSync } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Authority } from '@rmz/contracts';
import { createAuthorizer, createTokenIssuer, type GrantRecord } from '../../packages/auth-rbac/src/index.ts';
import type { Verify } from '../../packages/events/src/index.ts';

/** Synthetic Identity writer outside the three service processes. Each test owns a new signing key. */
export function visitorAuthority() {
  const epoch = Math.floor(Date.now() / 1000) * 1000;
  const expiry = epoch + 600_000;
  const deadline = new Date(expiry).toISOString();
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const realm = { issuer: 'w13-identity', audience: 'w13-gateway' };
  const window = { kid: 'w13', notBeforeMs: epoch - 60_000, signUntilMs: expiry, verifyUntilMs: expiry + 60_000 };
  const issue = createTokenIssuer({ ...realm, key: { ...window, privateKey } });
  const records = new Map<string, GrantRecord>();
  const register = (actor: Authority) => {
    const record: GrantRecord = {
      authority: structuredClone(actor), level: 2, sessionActive: true, grantActive: true, mfaVerified: false,
      grantStartsAtMs: epoch - 60_000, grantEndsAtMs: expiry, sessionExpiresAtMs: expiry,
    };
    records.set(actor.sessionId, record);
    return record;
  };
  const active = (actor: Readonly<Authority>) => {
    const record = records.get(actor.sessionId);
    const now = Date.now();
    return !!record?.sessionActive && record.grantActive && record.grantStartsAtMs <= now
      && now < record.sessionExpiresAtMs && now < (record.grantEndsAtMs ?? Infinity)
      && isDeepStrictEqual(record.authority, actor);
  };
  const verify: Verify = async (actor, permission) => active(actor) && actor.permissions.includes(permission);
  const authorizer = createAuthorizer({
    ...realm, keys: [{ ...window, publicKey }], cache: async () => 1,
    writer: async binding => records.get(binding.sessionId) ?? null,
  });
  return { active, authorizer, deadline, issue, register, verify };
}
