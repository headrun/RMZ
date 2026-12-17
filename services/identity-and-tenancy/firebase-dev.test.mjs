import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createDevTokenIssuer } from './firebase-dev.mjs';
import { createIdentityService } from './index.mjs';

const account = 'rmz-dev-auth-signer@rmz-campus-dev.iam.gserviceaccount.com';
const uid = 'synthetic-' + randomUUID();
const now = () => 1_800_000_000_555;
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const getAccessToken = async () => 'test.transport.only';
const failure = { message: 'Development token signing failed' };

function reply(options, { header, extra, keyId = 'mock-key' } = {}) {
  const claims = JSON.parse(JSON.parse(options.body).payload);
  const head = encode({ alg: 'RS256', kid: 'mock-key', ...header });
  return Response.json({ keyId, signedJwt: [head, encode({ ...claims, ...extra }), 'offline'].join('.') });
}

test('a verified local session signs only the synthetic UID through the fixed development binding', async () => {
  let request;
  let message;
  const createCustomToken = createDevTokenIssuer({
    now, getAccessToken, signer: 'ignored', endpoint: 'ignored', role: 'ignored',
    transport: async (url, options) => { request = { url, options }; return reply(options); },
  });
  const service = createIdentityService({
    accounts: [{ uid, grants: [{ tenantId: 'example', campusId: 'mumbai', role: 'guard', level: 2 }] }],
    sendOtp: async input => { message = input; }, createCustomToken, clock: now,
  });
  await service.requestOtp(uid);
  const session = service.signInWithOtp(message);
  const result = await service.issueFirebaseToken(session.sessionToken);
  const { url, options } = request;
  assert.equal(url, `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${account}:signJwt`);
  assert.equal(options.method, 'POST');
  assert.equal(options.redirect, 'error');
  assert.deepEqual(options.headers, {
    authorization: 'Bearer test.transport.only',
    'x-goog-user-project': 'rmz-campus-dev',
    'content-type': 'application/json',
  });
  const body = JSON.parse(options.body);
  assert.deepEqual(Object.keys(body), ['payload']);
  assert.deepEqual(JSON.parse(body.payload), {
    iss: account, sub: account, aud: 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit',
    uid, iat: 1_800_000_000, exp: 1_800_000_120,
  });
  assert.equal(result, (await reply(options).json()).signedJwt);
});

test('no default transport or credentials and no credential lookup for invalid identities', async () => {
  assert.throws(() => createDevTokenIssuer({}), /adapters required/);
  let calls = 0;
  const issuer = createDevTokenIssuer({ transport: () => calls++, getAccessToken: () => calls++ });
  for (const value of [null, 1, {}, randomUUID(), 'synthetic-person', uid + '\n', uid + 'x',
    'synthetic-00000000-0000-1000-8000-000000000000', 'synthetic-00000000-0000-4000-0000-000000000000']) {
    await assert.rejects(issuer(value), /Synthetic development UID required/);
  }
  assert.equal(calls, 0);
});

test('rejects invalid clocks and a late signing result at the exact expiration boundary', async () => {
  for (let time of [NaN, now()]) {
    const issuer = createDevTokenIssuer({
      getAccessToken, now: () => time,
      transport: (_, options) => {
        time = 1_800_000_120_000;
        return reply(options);
      },
    });
    await assert.rejects(issuer(uid), failure);
  }
});

test('redirects, issuer errors and malformed or altered JWTs fail closed without exposing provider details', async () => {
  for (const transport of [
    () => { throw new Error('test.transport.only'); },
    () => new Response('sensitive detail', { status: 403 }),
    () => Response.redirect('https://example.invalid/'),
    () => Response.json({ keyId: 'mock-key', signedJwt: 'malformed' }),
    ...[{ header: { alg: 'none' } }, { keyId: 'different' }, { extra: { uid: 'different' } },
      { extra: { claims: { admin: true } } }, { extra: { exp: 1_800_003_600 } }]
      .map(change => (_, options) => reply(options, change)),
  ]) {
    await assert.rejects(createDevTokenIssuer({ transport, getAccessToken, now })(uid), failure);
  }
  let calls = 0;
  for (const getAccessToken of [() => '', () => 'invalid\nheader', () => { throw new Error('sensitive'); }]) {
    const issuer = createDevTokenIssuer({ transport: () => calls++, getAccessToken, now });
    await assert.rejects(issuer(uid), failure);
  }
  assert.equal(calls, 0);
});
