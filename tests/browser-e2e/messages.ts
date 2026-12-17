import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { operations } from '@rmz/contracts';
import { adapterPermissions, createMessagingSimulator, type Configuration, type Destination,
  type Submission } from '../../packages/connectors/messaging/src/index.ts';
import { attempt } from '../../specs/integrations/messaging/contract.ts';
import { site } from '../../tools/headrun/options/community/scope.ts';

type Channel = Configuration['channel'];
export function mailbox() {
  const receipts: { channel: Channel; accepted: number; effects: number }[] = [];
  const seen = new Set<string>();
  async function deliver(channel: Channel, ref: string, email?: { to: string; code: string }) {
    assert(process.env.NODE_ENV === 'test' && process.env.RMZ_E2E_FIXTURES === '1');
    const key = createHash('sha256').update(channel + '/' + ref).digest('hex');
    if (seen.has(key)) return;
    const scope = { ...site, resource: 'employment-headrun' };
    const common = { ...scope, accountRef: 'test-' + channel, interfaceVersion: 'v1', environment: 'SIMULATION',
      templateRef: 'fixture-' + channel, templateVersion: 1 } as const;
    const worker = { ...scope, role: 'notification-adapter', principal: common.accountRef, permissions: Object.values(adapterPermissions),
      grantId: 'adapter-' + channel, grantVersion: 1, sessionId: randomUUID() };
    const template = { ...common, approved: true, templateId: 'uat-' + channel } as const;
    const binding = { bindingId: randomUUID(), version: 1, app: 'employee', platform: 'ANDROID' } as const;
    const config: Configuration = channel === 'EMAIL' ? { ...template, channel, from: 'test@rmz.example', domain: 'rmz.example', kind: 'otp' }
      : channel === 'SMS' ? { ...template, channel, senderId: 'RMZTEST', kind: 'alert' }
      : channel === 'WHATSAPP' ? { ...template, channel, senderId: 'bsp-test', language: 'en_IN', kind: 'invitation' }
      : { ...common, channel, app: binding.app, platform: binding.platform, projectId: 'rmz-test', appId: 'example.rmz.employee' };
    const contact = { contactRef: randomUUID(), payloadRef: randomUUID() };
    const expiresAt = new Date(Date.now() + 300_000).toISOString();
    const owner = { ...scope, principal: 'pilot-employee', role: 'employee', grantId: 'synthetic-device',
      grantVersion: 1, sessionId: randomUUID(), permissions: ['notifications.resolveNotificationHint'] };
    const job: Submission = { ...common, attemptId: randomUUID(), intentId: key, providerKey: key,
      expiresAt, recipientRef: channel === 'PUSH' ? owner.principal : contact.contactRef,
      target: channel === 'PUSH' ? { channel, binding, data: { hintId: key } } :
        channel === 'SMS' ? { channel, ...contact, kind: 'alert' } :
        channel === 'EMAIL' ? { channel, ...contact, kind: 'otp' } :
        { channel, ...contact, kind: 'invitation', language: 'en_IN' } };
    const destination: Destination = channel === 'PUSH'
      ? { binding, owner, current: owner, expiresAt, active: true, installation: 'test-install', currentInstallation: 'test-install', fid: 'test-id' }
      : channel === 'EMAIL' && email ? { ...contact, to: email.to, variables: { code: email.code } }
      : { ...contact, to: '+12025550101', variables: channel === 'WHATSAPP' ? { invitationRef: key } : {} };
    const ambiguous = channel === 'WHATSAPP';
    const simulator = createMessagingSimulator({ config, now: Date.now, seed: randomUUID(),
      authorize: async (_, lookup) => lookup.attemptId === job.attemptId && lookup.providerKey === key ? { command: job, worker } : null,
      resolve: async candidate => candidate.intentId === key ? destination : null,
      steps: [{ outcome: ambiguous ? 'LOST_AFTER_COMMIT' : { outcome: 'ACCEPTED' } }] });
    const result = await simulator.provider.submit(job);
    assert.equal(result.outcome, ambiguous ? 'UNKNOWN' : 'ACCEPTED');
    assert.deepEqual(await simulator.restart().lookup(attempt.strip().parse(job)), { outcome: 'ACCEPTED' });
    assert.deepEqual(await simulator.provider.submit(job), result);
    const stats = simulator.stats();
    assert.equal(stats.effects, 1);
    assert.equal(stats.submissions, 1);
    seen.add(key);
    receipts.push({ channel, accepted: 1, effects: stats.effects });
  }
  return {
    receipts,
    otp: (to: string, code: string) => deliver('EMAIL', randomUUID(), { to, code }),
    // Observe only successful, committed replies. Never rewrite the response.
    async committed(url: string, response: string) {
      if (url === '/_pilot/customer/guest-link') await deliver('WHATSAPP', response);
      if (url === '/_pilot/admin' + operations.createEmergencyBroadcast.path) {
        const message = operations.createEmergencyBroadcast.output.parse(JSON.parse(response));
        assert.equal(message.kind, 'DRILL');
        await deliver('SMS', message.broadcastId);
        await deliver('PUSH', message.broadcastId);
      }
    },
  };
}
