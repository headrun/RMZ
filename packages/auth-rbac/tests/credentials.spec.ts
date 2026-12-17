import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { AuthError, createTokenIssuer } from '../src/index.ts';
import { epoch, fixture, grant, keyPair, permission, realm, request } from './fixtures.ts';

const invalid = new AuthError('UNAUTHENTICATED');

describe('PRD-01, PRD-42 · closed access credential profile', () => {
  it('issues only a short-lived binding and uses the current permission list, never a stale token copy', async () => {
    const { current, token, time, verifier } = fixture();
    const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
    expect(claims.exp - claims.iat).toBe(300);
    expect(claims.grant).not.toHaveProperty('permissions');
    expect(claims).toMatchObject({ sub: current.authority.principal, iss: realm.issuer, aud: realm.audience });
    const authorize = verifier();
    time.current += 299_999;
    const result = await authorize(token, request);
    result.permissions.length = 0;
    expect(current.authority.permissions).toEqual([permission]);
    time.current++;
    await expect(authorize(token, request)).rejects.toEqual(invalid);
  });

  it('rejects malformed credentials, wrong realm, wrong key and noncanonical signatures before reading any store', async () => {
    const { token, verifier } = fixture();
    const writer = vi.fn(async () => grant());
    const cache = vi.fn(async () => 7);
    const authorize = verifier({ writer, cache });
    const [head, body, sig] = token.split('.');
    const altered = (sig.startsWith('a') ? 'b' : 'a') + sig.slice(1);
    for (const candidate of ['', '.', 'no-token', token + '.extra', 'Bearer ' + token, token + '=',
      head + '.' + body + '.' + altered, head + '.' + body + '.',
      head + '.' + body.slice(1) + '.' + sig, 'x'.repeat(4097)]) {
      await expect(authorize(candidate, request)).rejects.toEqual(invalid);
    }
    for (const options of [{ audience: 'other' }, { issuer: 'other' }, { keys: [] }, { keys: [keyPair().verification] }]) {
      await expect(verifier({ writer, cache, ...options })(token, request)).rejects.toEqual(invalid);
    }
    expect(writer).not.toHaveBeenCalled();
    expect(cache).not.toHaveBeenCalled();
  });

  it('enforces the exact schema, algorithm, time bounds and original encoding even with a valid signature', async () => {
    const { token, signing, verifier } = fixture();
    const [head, data] = token.split('.');
    const raw = Buffer.from(data, 'base64url').toString();
    const valid = JSON.parse(raw);
    const authorize = verifier();
    const signed = (text: string, prefix = head) => {
      const body = prefix + '.' + Buffer.from(text).toString('base64url');
      return body + '.' + sign(null, Buffer.from(body), signing.privateKey).toString('base64url');
    };
    for (const change of [
      { iat: valid.iat + 1 }, { exp: valid.exp + 1 }, { exp: valid.iat }, { exp: valid.exp - 0.1 },
      { iat: '123' }, { sub: undefined }, { extra: true }, { grant: { ...valid.grant, role: 'unknown' } },
      { grant: { ...valid.grant, permissions: [permission] } }, { grant: { ...valid.grant, grantVersion: -1 } },
    ]) {
      await expect(authorize(signed(JSON.stringify({ ...valid, ...change })), request)).rejects.toEqual(invalid);
    }
    for (const malformed of ['null', '{', ' ' + raw, '{"iss":"other",' + raw.slice(1)]) {
      await expect(authorize(signed(malformed), request)).rejects.toEqual(invalid);
    }
    for (const alg of ['none', 'HS256']) {
      const header = Buffer.from(JSON.stringify({ alg, typ: 'rmz-access+jwt', kid: signing.kid })).toString('base64url');
      await expect(authorize(signed(raw, header), request)).rejects.toEqual(invalid);
    }
  });

  it('caps expiry at the earliest grant, idle session or key cutoff and refuses a partial remaining second', async () => {
    const { current, time, issue, signing, now } = fixture();
    const expiry = (token: string) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).exp * 1000;
    expect(expiry(issue({ ...current, grantEndsAtMs: epoch + 3_399 }))).toBe(epoch + 3_000);
    expect(expiry(issue({ ...current, sessionExpiresAtMs: epoch + 2_000 }))).toBe(epoch + 2_000);
    const limited = createTokenIssuer({ ...realm, now, key: { ...signing, signUntilMs: epoch + 1000, verifyUntilMs: epoch + 5000 } });
    expect(expiry(limited(current))).toBe(epoch + 5000);
    expect(() => issue({ ...current, sessionExpiresAtMs: epoch + 999 })).toThrow(invalid);
    time.current += 1000;
    expect(() => limited(current)).toThrow('UNAVAILABLE');
  });

  it('validates key type, window, identifiers and lifetime before use', () => {
    const { signing, verification, verifier } = fixture();
    const { privateKey } = generateKeyPairSync('x25519');
    for (const options of [{ issuer: '' }, { audience: 'bad audience' }, { ttlSeconds: 0 }, { ttlSeconds: 301 },
      { ttlSeconds: 1.2 }, { key: { ...signing, privateKey } }, { key: { ...signing, privateKey: verification.publicKey } },
      { key: { ...signing, kid: '' } }, { key: { ...signing, signUntilMs: signing.notBeforeMs } },
      { key: { ...signing, verifyUntilMs: epoch } }]) {
      expect(() => createTokenIssuer({ ...realm, key: signing, ...options })).toThrow(TypeError);
    }
    expect(() => verifier({ keys: [{ ...verification, publicKey: signing.privateKey }] })).toThrow(TypeError);
  });

  it('permits only the rotation overlap and rejects a key retired while the writer is responding', async () => {
    const { current, token, verification, now, time, verifier } = fixture();
    const next = keyPair('key-2');
    const nextToken = createTokenIssuer({ ...realm, now, key: next.signing })(current);
    const authorize = verifier();
    await expect(authorize(nextToken, request)).rejects.toEqual(invalid);
    const retiring = { ...verification, signUntilMs: epoch + 1000, verifyUntilMs: epoch + 2000 };
    authorize.replaceKeys([retiring, next.verification]);
    expect(() => authorize.replaceKeys([verification, verification])).toThrow(TypeError);
    time.current += 1000;
    await expect(authorize(token, request)).resolves.toEqual(current.authority);
    await expect(authorize(nextToken, request)).resolves.toEqual(current.authority);
    time.current += 1000;
    await expect(authorize(token, request)).rejects.toEqual(invalid);
    await expect(authorize(nextToken, request)).resolves.toEqual(current.authority);
    const inFlight = verifier({ writer: async () => {
      inFlight.replaceKeys([]);
      return current;
    } });
    await expect(inFlight(token, request)).rejects.toEqual(invalid);
  });

  it('refuses credentials issued outside the approved signing window and rejects a bad clock', async () => {
    const { token, verification, verifier, time, current, issue } = fixture();
    for (const override of [{ notBeforeMs: epoch + 1000 }, { signUntilMs: epoch }]) {
      const authorize = verifier({ keys: [{ ...verification, ...override }] });
      await expect(authorize(token, request)).rejects.toEqual(invalid);
    }
    time.current = epoch - 120_000;
    expect(() => issue(current)).toThrow('UNAVAILABLE');
    time.current = NaN;
    await expect(verifier()(token, request)).rejects.toThrow('UNAVAILABLE');
  });
});
