import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { authority, id, instant } from '@rmz/contracts/core';
import { binding, route, submission, target } from '../../../../specs/integrations/messaging/contract.ts';
import type { Submission } from '../../../../specs/integrations/messaging/contract.ts';

// One approved template revision or registered app per configured adapter.
// The command cannot supply the sender, provider template ID or Firebase project.
const registered = route.extend({
  templateRef: submission.shape.templateRef, templateVersion: submission.shape.templateVersion,
});
const template = registered.extend({ approved: z.literal(true), templateId: id });
const [sms, email, whatsapp] = target.options;
const address = z.email().max(254);
export const configuration = z.discriminatedUnion('channel', [
  template.extend({ channel: sms.shape.channel, senderId: id, kind: sms.shape.kind }),
  template.extend({
    channel: email.shape.channel, from: address, domain: z.hostname(), kind: email.shape.kind,
  }).refine(c => c.from.split('@')[1].toLowerCase() === c.domain.toLowerCase()),
  template.extend({
    channel: whatsapp.shape.channel, senderId: id, language: whatsapp.shape.language, kind: whatsapp.shape.kind,
  }),
  registered.extend({
    channel: z.literal('PUSH'), app: binding.shape.app, platform: binding.shape.platform,
    projectId: z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/),
    appId: z.string().max(255),
  }).refine(c => c.platform === 'IOS'
    ? /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(c.appId)
    : /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/.test(c.appId)),
]);
export type Configuration = z.infer<typeof configuration>;

const contact = z.strictObject({
  contactRef: id, payloadRef: id, to: z.string(), variables: z.record(z.string(), z.string()),
});
const device = z.strictObject({
  binding, owner: authority, current: authority, active: z.literal(true), expiresAt: instant,
  installation: id, currentInstallation: id, fid: z.string().regex(/^\S{1,512}$/),
});
export type Destination = z.infer<typeof contact> | z.infer<typeof device>;

const values = {
  otp: z.strictObject({ code: z.string().regex(/^\d{6}$/) }),
  pickup: z.strictObject({ pickupCode: z.string().regex(/^\d{4,10}$/) }),
  pass: z.strictObject({ passRef: id }), orderUpdate: z.strictObject({ orderRef: id }),
  verification: z.strictObject({ verificationRef: id }), receipt: z.strictObject({ receiptRef: id }),
  invitation: z.strictObject({ invitationRef: id }), update: z.strictObject({ updateRef: id }),
  alert: z.strictObject({}), welcome: z.strictObject({}),
};

export function matches(config: Configuration, job: Submission) {
  const t = job.target;
  if (job.templateRef !== config.templateRef || job.templateVersion !== config.templateVersion) return false;
  if (t.channel === 'PUSH') {
    return config.channel === 'PUSH' && config.platform === t.binding.platform && config.app === t.binding.app;
  }
  return t.channel === config.channel && t.kind === config.kind
    && (t.channel !== 'WHATSAPP' || (config.channel === 'WHATSAPP' && t.language === config.language));
}

// Resolve private material in memory for exactly one call. No raw body is accepted.
export function makePacket(config: Configuration, job: Submission, destination: Destination, now: number) {
  const t = job.target;
  if (!(now < Date.parse(job.expiresAt)) || !matches(config, job)) return null;
  if (config.channel === 'PUSH' && t.channel === 'PUSH') {
    const d = device.parse(destination);
    const a = d.current;
    if (!isDeepStrictEqual(d.binding, t.binding) || !isDeepStrictEqual(d.owner, a)
      || a.principal !== job.recipientRef || a.resource !== job.resource
      || a.tenant !== job.tenant || a.campus !== job.campus
      || !a.permissions.includes('notifications.resolveNotificationHint')
      || (config.app !== 'employee') !== Boolean(a.shiftId)
      || d.installation !== d.currentInstallation) return null;
    const deadline = Math.min(Date.parse(job.expiresAt), Date.parse(d.expiresAt));
    if (deadline <= now) return null;
    const message = { fid: d.fid, data: { hintId: t.data.hintId } };
    const platform = config.platform === 'ANDROID' ? {
      android: {
        restricted_package_name: config.appId,
        ttl: `${Math.min(2_419_200, Math.floor((deadline - now) / 1_000))}s`,
      },
    } : {
      apns: {
        headers: {
          'apns-topic': config.appId, 'apns-push-type': 'background', 'apns-priority': '5',
          'apns-expiration': String(Math.floor(deadline / 1_000)),
        },
        payload: { aps: { 'content-available': 1 } },
      },
    };
    return { channel: config.channel, projectId: config.projectId, message: { ...message, ...platform } };
  }
  if (config.channel === 'PUSH' || t.channel === 'PUSH') return null;
  const d = contact.parse(destination);
  if (d.contactRef !== t.contactRef || d.payloadRef !== t.payloadRef) return null;
  const fields = {
    templateId: config.templateId, expiresAt: job.expiresAt, variables: values[t.kind].parse(d.variables),
  };
  if (config.channel === 'EMAIL') {
    return { ...fields, channel: config.channel, from: config.from, to: address.parse(d.to) };
  }
  const phone = { ...fields, senderId: config.senderId, to: z.string().regex(/^\+[1-9]\d{7,14}$/).parse(d.to) };
  return config.channel === 'WHATSAPP'
    ? { ...phone, channel: config.channel, language: config.language }
    : { ...phone, channel: config.channel };
}
export type Packet = NonNullable<ReturnType<typeof makePacket>>;
