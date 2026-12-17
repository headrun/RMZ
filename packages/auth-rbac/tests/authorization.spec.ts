import { describe, expect, it, vi } from 'vitest';
import { AuthError, grantVersionKey, type GrantBinding, type GrantRecord } from '../src/index.ts';
import { epoch, fixture, grant, permission, request } from './fixtures.ts';

const forbidden = new AuthError('FORBIDDEN');

describe('PRD-01–04, PRD-42 · writer-confirmed authority', () => {
  it('checks every requested and signed dimension against a fresh exact grant, including absent shifts', async () => {
    const { current, verifier, token } = fixture();
    const writer = vi.fn(async () => current);
    const authorize = verifier({ writer });
    const dimensions = {
      principal: 'person-b', campus: 'campus-b', tenant: 'tenant-b', resource: 'resource-b', role: 'visitor',
      grantId: 'grant-b', sessionId: 'session-b', grantVersion: 8, shiftId: 'shift-b',
    };
    for (const [key, value] of Object.entries(dimensions)) {
      await expect(authorize(token, { ...request, [key]: value })).rejects.toEqual(forbidden);
      const other = grant({ [key]: value });
      other.grantEndsAtMs = epoch + 300_000;
      await expect(verifier({ writer: async () => other })(token, request)).rejects.toEqual(forbidden);
    }
    await expect(authorize(token, { ...request, tenant: '' })).rejects.toEqual(forbidden);
    await expect(authorize(token, { ...request, permission: '*' })).rejects.toEqual(forbidden);
    expect(writer).not.toHaveBeenCalled();
    await expect(authorize(token, request)).resolves.toEqual(current.authority);
    await expect(authorize(token, { ...request, permission: 'identity-and-tenancy.revokeGrant' })).rejects.toEqual(forbidden);
    current.authority.permissions = [];
    await expect(authorize(token, request)).rejects.toEqual(forbidden);
    expect(writer).toHaveBeenCalledTimes(3);
  });

  it.each(['site-admin', 'tenant-admin'])('requires current MFA and level 3 at issue and execution for %s', async role => {
    const { verifier, issue } = fixture();
    const record = grant({ role });
    record.authority.permissions = ['identity-and-tenancy.revokeGrant'];
    const adminRequest = { ...request, permission: record.authority.permissions[0] };
    const authorize = verifier({ writer: async () => record });
    expect(() => issue(record)).toThrow('FORBIDDEN');
    record.level = 3;
    expect(() => issue(record)).toThrow('FORBIDDEN');
    record.mfaVerified = true;
    const token = issue(record);
    await expect(authorize(token, adminRequest)).resolves.toEqual(record.authority);
    await expect(authorize(token, { ...adminRequest, tenant: 'tenant-b' })).rejects.toEqual(forbidden);
    record.level = 2;
    await expect(authorize(token, adminRequest)).rejects.toEqual(forbidden);
    record.level = 3;
    record.mfaVerified = false;
    await expect(authorize(token, adminRequest)).rejects.toEqual(forbidden);
  });

  it('does not downgrade MFA when an administrator selects a non-administrative grant', async () => {
    const { current, issue, token, verifier } = fixture();
    current.adminAccount = true;
    const authorize = verifier();
    expect(() => issue(current)).toThrow('FORBIDDEN');
    await expect(authorize(token, request)).rejects.toEqual(forbidden);
    current.mfaVerified = true;
    await expect(authorize(issue(current), request)).resolves.toEqual(current.authority);
  });

  it('cannot use the private account vault as either side of a tenant/campus scope', () => {
    const { issue } = fixture();
    expect(() => issue(grant({ tenant: 'identity-vault' }))).toThrow('FORBIDDEN');
    expect(() => issue(grant({ campus: 'identity-vault' }))).toThrow('FORBIDDEN');
  });

  it.each(['guard', 'supervisor', 'parking', 'valet', 'runner', 'facilities', 'reception', 'lobby-manager'])(
    'requires an active and time-bound shift for %s including on resume', async role => {
      const { issue, verifier, time } = fixture();
      const record = grant({ role });
      expect(() => issue(record)).toThrow('FORBIDDEN');
      record.authority.shiftId = 'shift-a';
      expect(() => issue(record)).toThrow('FORBIDDEN');
      record.grantEndsAtMs = epoch + 300_000;
      const token = issue(record);
      const authorize = verifier({ writer: async () => record });
      await expect(authorize(token, request)).resolves.toEqual(record.authority);
      record.authority.shiftId = 'shift-b';
      await expect(authorize(token, request)).rejects.toEqual(forbidden);
      delete record.authority.shiftId;
      await expect(authorize(token, request)).rejects.toEqual(forbidden);
      record.authority.shiftId = 'shift-a';
      record.grantEndsAtMs = epoch + 10_000;
      record.grantStartsAtMs = epoch + 1;
      await expect(authorize(token, request)).rejects.toEqual(forbidden);
      time.current++;
      await expect(authorize(token, request)).resolves.toEqual(record.authority);
      time.current = record.grantEndsAtMs;
      await expect(authorize(token, request)).rejects.toEqual(forbidden);
    },
  );

  it.each(['employee', 'visitor', 'content', 'finance', 'outlet', 'organiser'])(
    'uses the current resource assignment and exact consent permission for %s', async role => {
      const { issue, verifier } = fixture();
      const record = grant({ role, resource: role + '-a' });
      const authorize = verifier({ writer: async () => record });
      const token = issue(record);
      await expect(authorize(token, { ...request, resource: role + '-a' })).resolves.toEqual(record.authority);
      await expect(authorize(token, { ...request, resource: role + '-b' })).rejects.toEqual(forbidden);
      await expect(authorize(token, { ...request, permission: 'identity-and-tenancy.setConsentChoice' })).rejects.toEqual(forbidden);
    },
  );

  it('denies a revoked duty on two devices even with dropped invalidation and leaves other grants intact', async () => {
    const { issue, verifier } = fixture();
    const duty: GrantRecord = {
      ...grant({ role: 'guard', shiftId: 'shift-a', resource: 'gate-a' }), grantEndsAtMs: epoch + 60_000,
    };
    const secondDevice = { ...duty, authority: { ...duty.authority, sessionId: 'session-b' } };
    const employee = grant({ grantId: 'grant-b' });
    const otherCampus = grant({ grantId: 'grant-c', campus: 'campus-b' });
    const records = [duty, secondDevice, employee, otherCampus];
    const [guardA, guardB, regular, other] = records.map(issue);
    const writer = vi.fn(async (binding: GrantBinding) => records.find(({ authority }) =>
      authority.grantId === binding.grantId && authority.sessionId === binding.sessionId) ?? null);
    const cache = vi.fn(async () => 7);
    const authorize = verifier({ writer, cache });
    await expect(authorize(guardA, request)).resolves.toEqual(duty.authority);
    await expect(authorize(guardB, request)).resolves.toEqual(secondDevice.authority);
    for (const record of [duty, secondDevice]) {
      record.authority.grantVersion++;
      record.grantActive = false;
    }
    await expect(authorize(guardA, request)).rejects.toEqual(forbidden);
    await expect(authorize(guardB, request)).rejects.toEqual(forbidden);
    await expect(authorize(regular, request)).resolves.toEqual(employee.authority);
    await expect(authorize(other, { ...request, campus: 'campus-b' })).resolves.toEqual(otherCampus.authority);
    expect(writer).toHaveBeenCalledTimes(6);
    expect(cache).toHaveBeenCalledTimes(6);
    expect(grantVersionKey(duty.authority)).toBe(grantVersionKey(secondDevice.authority));
    expect(grantVersionKey(duty.authority)).not.toBe(grantVersionKey(employee.authority));
  });

  it('rechecks sign-out and idle expiry, while a new session can recover', async () => {
    const { current, token, verifier, issue } = fixture();
    const authorize = verifier();
    current.sessionActive = false;
    await expect(authorize(token, request)).rejects.toThrow('UNAUTHENTICATED');
    current.sessionActive = true;
    current.sessionExpiresAtMs = epoch;
    await expect(authorize(token, request)).rejects.toThrow('UNAUTHENTICATED');
    current.sessionExpiresAtMs = epoch + 60_000;
    current.authority.sessionId = 'new-session';
    await expect(authorize(token, request)).rejects.toEqual(forbidden);
    await expect(authorize(issue(current), request)).resolves.toEqual(current.authority);
  });

  it('rejects unknown grants and malformed or unrecognised authority, even on a matching cache hit', async () => {
    const { token, verifier, current, issue } = fixture();
    const cache = async () => current.authority.grantVersion;
    await expect(verifier({ writer: async () => null, cache })(token, request)).rejects.toEqual(forbidden);
    for (const record of [
      { ...current, grantStartsAtMs: NaN }, { ...current, grantEndsAtMs: Infinity },
      { ...current, sessionExpiresAtMs: NaN }, grant({ role: 'identity-auth' }),
      grant({ permissions: [''] }), grant({ grantId: '' }),
    ]) {
      await expect(verifier({ writer: async () => record, cache })(token, request)).rejects.toThrow('UNAVAILABLE');
      expect(() => issue(record)).toThrow('UNAVAILABLE');
    }
  });

  it('keeps grant-version keys specific to each duty and independent of the session or requested operation', () => {
    const { authority } = grant();
    const original = grantVersionKey(authority);
    for (const field of ['tenant', 'campus', 'principal', 'role', 'shiftId', 'resource', 'grantId']) {
      expect(grantVersionKey({ ...authority, [field]: 'other' })).not.toBe(original);
    }
    expect(grantVersionKey({ ...authority, sessionId: 'other', grantVersion: 99 })).toBe(original);
    expect(original).not.toContain(permission);
    expect(original).not.toContain(authority.sessionId);
  });
});
