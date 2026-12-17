// Invoke via the Auth emulator with --project demo-rmz-campus. Never call a cloud endpoint.
import assert from 'node:assert/strict';
import { signInFixture } from './identity-fixture.mjs';
const project = 'demo-rmz-campus';
assert.equal(process.env.FIREBASE_AUTH_EMULATOR_HOST, '127.0.0.1:9099');
assert.equal(process.env.GCLOUD_PROJECT, project);
const { identity, uid, sessionToken } = await signInFixture(async uid => JSON.stringify({ uid }));
const token = await identity.issueFirebaseToken(sessionToken);
const endpoint = 'http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:';
async function request(action, body) {
  const response = await fetch(endpoint + action + '?key=demo-rmz-campus', {
    method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error',
    body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 200, action);
  return response.json();
}
const { idToken, isNewUser } = await request('signInWithCustomToken', { token, returnSecureToken: true });
assert.ok(idToken && isNewUser);
const { users } = await request('lookup', { idToken });
assert.equal(users.length, 1);
assert.equal(users[0].localId, uid);
const claims = JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url'));
assert.equal(claims.aud, project);
assert.equal(claims.firebase.sign_in_provider, 'custom');
identity.signOut(sessionToken);
await assert.rejects(identity.issueFirebaseToken(sessionToken));
await request('delete', { idToken });
console.log('PASS  Synthetic OTP → identity → Firebase Auth emulator → lookup, logout, cleanup');
