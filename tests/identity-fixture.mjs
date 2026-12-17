import { createIdentityService } from '../services/identity-and-tenancy/index.mjs';
import { createMessaging } from '../services/partners/messaging/index.mjs';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';

export const scope = { campusId: 'campus-demo', tenantId: 'tenant-demo' };

// The address belongs to a fictional number range. This transport has no network path.
export async function signInFixture(createCustomToken) {
  const uid = 'synthetic-' + randomUUID();
  let received;
  const messages = createMessaging({
    ...scope,
    sms: {
      senderId: 'RMZTEST', templates: { otp: 'test-otp' },
      async transport({ to, variables }) {
        assert.equal(to, '+12025550101');
        received = variables.code;
        return { status: 'accepted' };
      },
    },
  });
  const identity = createIdentityService({
    accounts: [{ uid, grants: [{ ...scope, role: 'employee', level: 2 }] }],
    createCustomToken,
    async sendOtp({ uid: target, otp, challengeId, expiresAt }) {
      assert.equal(target, uid);
      return messages.sendOtp({
        ...scope, channel: 'sms', to: '+12025550101', code: otp, requestId: challengeId, expiresAt,
      });
    },
  });
  const { challengeId } = await identity.requestOtp(uid);
  assert.ok(typeof received === 'string' && received.length === 6);
  const { sessionToken } = identity.signInWithOtp({ challengeId, otp: received });
  assert.throws(() => identity.signInWithOtp({ challengeId, otp: received }), /Access denied/);
  assert.equal(identity.authorize(sessionToken, { ...scope, role: 'employee' }).uid, uid);
  assert.throws(() => identity.authorize(sessionToken, { ...scope, tenantId: 'other', role: 'employee' }));
  return { identity, uid, sessionToken };
}
