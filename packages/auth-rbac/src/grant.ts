import { authority, id, type Authority } from '@rmz/contracts/core';
import { role } from '@rmz/contracts/identity-and-tenancy';

export class AuthError extends Error {
  readonly code: 'UNAUTHENTICATED' | 'FORBIDDEN' | 'UNAVAILABLE';

  constructor(code: AuthError['code']) {
    super(code);
    this.code = code;
    this.name = 'AuthError';
  }
}

const shiftRoles = new Set([
  'guard', 'supervisor', 'parking', 'valet', 'runner', 'facilities', 'reception', 'lobby-manager',
]);

export type GrantBinding = Readonly<Omit<Authority, 'permissions'>>;
export const bindingSchema = authority.omit({ permissions: true }).extend({ role });
export const requestSchema = bindingSchema.partial().required({ tenant: true, campus: true })
  .extend({ permission: id });
export const dimensions = bindingSchema.keyof().options;

/** One coherent read from Identity. Permissions are effective for this role,
 * campus policy and verification level. Never accept these fields from a client. */
export interface GrantRecord {
  authority: Authority;
  sessionActive: boolean;
  grantActive: boolean;
  level: 1 | 2 | 3;
  /** Identity sets this for an administrator using a second, non-admin grant. */
  adminAccount?: boolean;
  mfaVerified: boolean;
  /** Earlier of idle cutoff and absolute session expiry. All times are epoch ms. */
  sessionExpiresAtMs: number;
  grantStartsAtMs: number;
  grantEndsAtMs?: number;
}

/** Must read session, membership, grant, shift and effective permissions from
 * the active writer on every call. Return null for missing or revoked access. */
export type GrantWriter = (binding: GrantBinding, signal: AbortSignal) => Promise<GrantRecord | null>;

/** A monotonic version can reject a stale token across all its sessions.
 * A version from this optional read path can never establish current access. */
export type VersionCache = (key: string, signal: AbortSignal) => Promise<number | null>;

export function grantVersionKey(binding: GrantBinding): string {
  const { principal, tenant, campus, role, resource, shiftId, grantId } = binding;
  return JSON.stringify(['rmz:grant:v1', principal, tenant, campus, role, resource, shiftId ?? null, grantId]);
}

export function checkGrant(record: GrantRecord | null, now: number): Authority {
  if (!record) throw new AuthError('FORBIDDEN');
  const { sessionActive, grantActive, adminAccount, mfaVerified, level,
    sessionExpiresAtMs, grantStartsAtMs, grantEndsAtMs } = record;
  const current = authority.safeParse(record.authority);
  if (!current.success || !role.safeParse(current.data.role).success
    || typeof mfaVerified !== 'boolean' || ![1, 2, 3].includes(level)
    || (adminAccount !== undefined && typeof adminAccount !== 'boolean')
    || !Number.isSafeInteger(sessionExpiresAtMs) || !Number.isSafeInteger(grantStartsAtMs)
    || (grantEndsAtMs !== undefined && !Number.isSafeInteger(grantEndsAtMs))) {
    throw new AuthError('UNAVAILABLE');
  }

  if (sessionActive !== true || now >= sessionExpiresAtMs) throw new AuthError('UNAUTHENTICATED');
  const { role: grantRole, shiftId, tenant, campus } = current.data;
  const admin = grantRole === 'tenant-admin' || grantRole === 'site-admin';
  if (grantActive !== true || now < grantStartsAtMs || (grantEndsAtMs !== undefined && now >= grantEndsAtMs)
    || tenant === 'identity-vault' || campus === 'identity-vault'
    || (admin && level !== 3) || ((admin || adminAccount) && !mfaVerified)
    || (shiftRoles.has(grantRole) && !shiftId) || (shiftId !== undefined && grantEndsAtMs === undefined)) {
    throw new AuthError('FORBIDDEN');
  }
  return current.data;
}

/** Compare every dimension, including the absence of a shift. */
export function matches(binding: GrantBinding, current: Authority): boolean {
  return dimensions.every(field => binding[field] === current[field]);
}
