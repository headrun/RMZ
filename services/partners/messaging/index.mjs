import { createHash, createHmac, randomBytes } from 'node:crypto';
import { configuredForPush, postPush } from './fcm.mjs';

const routes = {
  sms: ['otp', 'pass', 'alert', 'pickup', 'orderUpdate'],
  email: ['otp', 'pass', 'welcome'],
  whatsapp: ['pass', 'pickup', 'orderUpdate'],
  push: ['alert', 'update'],
};
const identifier = /^[A-Za-z0-9_+.:-]{1,128}$/;
const isId = value => typeof value === 'string' && identifier.test(value);
const isRecord = value => value !== null && typeof value === 'object'
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const hasOnly = (value, keys) => isRecord(value) && Object.keys(value).every(key => keys.includes(key));

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

function emailDomain(address) {
  if (typeof address !== 'string' || address.length > 254) return;
  const [local, domain, ...extra] = address.split('@');
  if (extra.length || !domain || local.length > 64 || !/^[a-zA-Z0-9_+%'-]+(?:\.[a-zA-Z0-9_+%'-]+)*$/.test(local)) return;
  const labels = domain.split('.');
  if (labels.length > 1 && labels.every(part => /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(part))) {
    return domain.toLowerCase();
  }
}

function templateEnvelope(config, { channel, kind, to, expiresAt }, variables) {
  if (typeof config?.transport !== 'function' || !Object.hasOwn(config.templates ?? {}, kind)) fail('NOT_CONFIGURED');
  const template = config.templates[kind];
  const envelope = { channel, kind, to, variables, expiresAt };
  if (channel === 'email') {
    if (!emailDomain(to)) fail('INVALID_DESTINATION');
    if (typeof config.domain !== 'string' || emailDomain(config.from) !== config.domain.toLowerCase()) {
      fail('NOT_CONFIGURED');
    }
    envelope.from = config.from;
  } else {
    if (typeof to !== 'string' || !/^\+[1-9]\d{7,14}$/.test(to)) fail('INVALID_DESTINATION');
    if (!isId(config.senderId)) fail('NOT_CONFIGURED');
    envelope.senderId = config.senderId;
  }
  if (channel === 'whatsapp') {
    if (template?.approved !== true || !isId(template.language)) fail('TEMPLATE_NOT_APPROVED');
    envelope.language = template.language;
    envelope.templateId = template.id;
  } else {
    envelope.templateId = template;
  }
  if (!isId(envelope.templateId)) fail('NOT_CONFIGURED');
  return envelope;
}

function variablesFor({ kind, variables = {} }) {
  const field = { pass: 'passRef', pickup: 'pickupCode', orderUpdate: 'orderRef' }[kind];
  if (!field) {
    if (!hasOnly(variables, [])) fail('INVALID_MESSAGE');
    return {};
  }
  if (!hasOnly(variables, [field]) || !isId(variables[field])) fail('INVALID_MESSAGE');
  return { [field]: variables[field] };
}

async function postTemplate(transport, envelope) {
  const result = await transport(envelope);
  if (result?.status === 'accepted') return 'accepted';
  if (result?.status === 'rejected') return 'REJECTED';
  if (result?.status === 'not_sent') return 'NOT_SENT';
  return 'OUTCOME_UNKNOWN';
}

async function deliver(post, expiresAt, now) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!(now() < expiresAt)) fail('EXPIRED');
    let outcome;
    try {
      outcome = await post();
    } catch {
      // A network failure can hide a successful send. Never surface provider errors.
      fail('OUTCOME_UNKNOWN');
    }
    if (outcome === 'accepted' || outcome === 'validated') return Object.freeze({ status: outcome });
    if (outcome !== 'NOT_SENT') fail(outcome);
  }
  fail('NOT_SENT');
}

// Trusted, internal service boundary. Resolve the address and scope from the same
// authorised account or device record. Never forward a client payload directly.
export function createMessaging({ campusId, tenantId, sms, email, whatsapp, push, now = Date.now } = {}) {
  if (!isId(campusId) || !isId(tenantId) || typeof now !== 'function') fail('NOT_CONFIGURED');
  const channels = { sms, email, whatsapp, push };
  const ledger = new Map();
  const fingerprintKey = randomBytes(32);

  async function submit(request, otp) {
    if (!isRecord(request) || request.campusId !== campusId || request.tenantId !== tenantId) fail('SCOPE_DENIED');
    const { requestId, channel, to, expiresAt, platform } = request;
    const kind = otp ? 'otp' : request.kind;
    const base = ['campusId', 'tenantId', 'requestId', 'channel', 'to', 'expiresAt'];
    const fields = otp ? ['code'] : channel === 'push' ? ['kind', 'platform'] : ['kind', 'variables'];
    if (!hasOnly(request, [...base, ...fields]) || !isId(requestId) || !Number.isSafeInteger(expiresAt)
      || typeof channel !== 'string' || !Object.hasOwn(routes, channel) || !routes[channel].includes(kind)
      || (!otp && kind === 'otp')) fail('INVALID_MESSAGE');
    if (otp && (typeof request.code !== 'string' || !/^\d{6}$/.test(request.code))) fail('INVALID_MESSAGE');

    // One ID identifies one channel submission for one recipient. Never put OTPs or
    // raw contact information in keys, error messages, public results or logs.
    const idempotencyKey = createHash('sha256').update(JSON.stringify([campusId, tenantId, requestId])).digest('hex');
    const config = channels[channel];
    let post;
    let payload;
    if (channel === 'push') {
      if (!['ios', 'android'].includes(platform) || typeof to !== 'string' || !/^\S+$/.test(to)) fail('INVALID_DESTINATION');
      if (!configuredForPush(config, platform)) fail('NOT_CONFIGURED');
      payload = { kind, to, platform, expiresAt };
      const settings = { ...config };
      post = () => postPush(settings, payload, now);
    } else {
      const variables = Object.freeze(otp ? { code: request.code } : variablesFor(request));
      const envelope = templateEnvelope(config, { channel, kind, to, expiresAt }, variables);
      const { transport } = config;
      payload = Object.freeze({ ...envelope, idempotencyKey });
      post = () => postTemplate(transport, payload);
    }

    const fingerprint = createHmac('sha256', fingerprintKey).update(JSON.stringify(payload)).digest('hex');
    const prior = ledger.get(idempotencyKey);
    if (prior) {
      if (prior.fingerprint !== fingerprint) fail('REQUEST_CONFLICT');
      return prior.result;
    }
    // Local test ledger. Stop at capacity instead of silently forgetting past sends.
    if (!(now() < expiresAt)) fail('EXPIRED');
    if (ledger.size >= 10_000) fail('LEDGER_FULL');
    const result = Promise.resolve().then(() => deliver(post, expiresAt, now));
    ledger.set(idempotencyKey, { fingerprint, result });
    return result;
  }

  return Object.freeze({ send: request => submit(request, false), sendOtp: request => submit(request, true) });
}
