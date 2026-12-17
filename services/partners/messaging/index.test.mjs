import test from 'node:test';
import assert from 'node:assert/strict';
import { createMessaging } from './index.mjs';

const scope = { campusId: 'campus-A', tenantId: 'tenant-A' };
const start = 1_800_000_000_000;
const base = { ...scope, requestId: 'challenge-1', expiresAt: start + 300_000 };
const otp = { ...base, channel: 'sms', to: '+12025550101', code: '001276' };
const opts = { ...scope, now: () => start };
const sms = { senderId: 'RMZTEST', templates: { otp: 'sms-otp', alert: 'sms-alert', pass: 'sms-pass',
  pickup: 'sms-pickup', orderUpdate: 'sms-order' } };
const email = { from: 'noreply@rmz.example', domain: 'rmz.example',
  templates: { otp: 'email-otp', pass: 'email-pass', welcome: 'email-welcome' } };
const approved = { id: 'visit_pass', language: 'en_IN', approved: true };
const whatsapp = { senderId: 'business-test', templates: { pass: approved,
  pickup: { ...approved, id: 'pickup' }, orderUpdate: { ...approved, id: 'order_update' } } };
const pass = { ...base, channel: 'whatsapp', to: otp.to, kind: 'pass', variables: { passRef: 'opaque-pass-ref' } };
const device = { ...base, channel: 'push', kind: 'alert', platform: 'android', to: 'synthetic-installation' };
const push = { projectId: 'rmz-campus-dev', androidPackage: 'example.rmz.employee',
  iosBundleId: 'example.rmz.employee', getAccessToken: async () => 'synthetic-oauth' };
const success = { status: 'accepted' };
const message = { name: 'projects/rmz-campus-dev/messages/synthetic' };

test('scope, configured sender, provider and exact template are mandatory', async () => {
  assert.throws(() => createMessaging(), { code: 'NOT_CONFIGURED' });
  let posts = 0;
  const transport = async () => { posts++; return success; };
  for (const invalid of [undefined, sms, { ...sms, senderId: '', transport }, { ...sms, templates: {}, transport }]) {
    await assert.rejects(createMessaging({ ...opts, sms: invalid }).sendOtp(otp), { code: 'NOT_CONFIGURED' });
  }
  const service = createMessaging({ ...opts, sms: { ...sms, transport }, whatsapp: { ...whatsapp, transport } });
  for (const invalid of [{ campusId: 'campus-B' }, { tenantId: 'tenant-B' }, { tenantId: undefined }]) {
    await assert.rejects(service.sendOtp({ ...otp, ...invalid }), { code: 'SCOPE_DENIED' });
    await assert.rejects(service.send({ ...pass, ...invalid }), { code: 'SCOPE_DENIED' });
  }
  assert.equal(posts, 0);
});

test('concurrent OTP, safe retry and later replay submit one copy with one scoped key', async () => {
  const attempts = [];
  const transport = async envelope => {
    attempts.push(envelope);
    if (attempts.length === 1) return { status: 'not_sent' };
    return { ...success, providerId: 'private' };
  };
  const { sendOtp } = createMessaging({ ...opts, sms: { ...sms, transport } });
  assert.deepEqual(await Promise.all([sendOtp(otp), sendOtp({ ...otp })]), [success, success]);
  assert.deepEqual(await sendOtp(otp), success);
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0], attempts[1]);
  const { idempotencyKey } = attempts[0];
  assert.match(idempotencyKey, /^[0-9a-f]{64}$/);
  assert.deepEqual(attempts[0], { channel: 'sms', kind: 'otp', senderId: sms.senderId, to: otp.to,
    variables: { code: otp.code }, templateId: 'sms-otp', expiresAt: otp.expiresAt, idempotencyKey });
  for (const change of [{ to: '+12025550102' }, { code: '100001' }, { expiresAt: otp.expiresAt + 1 }]) {
    await assert.rejects(sendOtp({ ...otp, ...change }), { code: 'REQUEST_CONFLICT' });
  }
  assert.equal(attempts.length, 2);
  const other = createMessaging({ ...opts, tenantId: 'tenant-B', sms: { ...sms, transport } });
  await other.sendOtp({ ...otp, tenantId: 'tenant-B' });
  assert.notEqual(attempts[2].idempotencyKey, idempotencyKey);
});

test('ambiguous outcomes stay blocked, provider errors are private and retries are bounded', async () => {
  for (const [outcome, code, expected] of [
    ['not_sent', 'NOT_SENT', 2], ['rejected', 'REJECTED', 1],
    ['unexpected', 'OUTCOME_UNKNOWN', 1], ['throw', 'OUTCOME_UNKNOWN', 1],
  ]) {
    let attempts = 0;
    const transport = async () => {
      attempts++;
      if (outcome === 'throw') throw new Error(otp.code + otp.to);
      return { status: outcome, details: otp.code };
    };
    const service = createMessaging({ ...opts, sms: { ...sms, transport } });
    for (let i = 0; i < 2; i++) {
      await assert.rejects(service.sendOtp(otp), error =>
        error.code === code && error.message === code && !error.cause && !JSON.stringify(error).includes(otp.code));
    }
    assert.equal(attempts, expected);
  }
});

test('expired codes are never submitted, including after confirmed non-submission', async () => {
  let now = start;
  let posts = 0;
  const transport = async () => { posts++; now = otp.expiresAt; return { status: 'not_sent' }; };
  const service = createMessaging({ ...scope, now: () => now, sms: { ...sms, transport } });
  await assert.rejects(service.sendOtp({ ...otp, expiresAt: start, requestId: 'expired' }), { code: 'EXPIRED' });
  await assert.rejects(service.sendOtp(otp), { code: 'EXPIRED' });
  assert.equal(posts, 1);
});

test('fixed channel routes cover welcome, OTP, alerts, passes and order messages', async () => {
  const sent = [];
  const transport = async envelope => { sent.push(envelope); return success; };
  const service = createMessaging({ ...opts, sms: { ...sms, transport },
    email: { ...email, transport }, whatsapp: { ...whatsapp, transport } });
  const address = 'example+staff@example.org';
  await service.sendOtp({ ...otp, channel: 'email', to: address });
  assert.equal(sent[0].from, email.from);
  assert.deepEqual(sent[0].variables, { code: otp.code });
  for (const [channel, kinds] of [
    ['email', ['pass', 'welcome']], ['sms', ['alert', 'pass', 'pickup', 'orderUpdate']],
    ['whatsapp', ['pass', 'pickup', 'orderUpdate']],
  ]) {
    for (const kind of kinds) {
      const variables = { pass: pass.variables, pickup: { pickupCode: '4321' }, orderUpdate: { orderRef: 'opaque' } }[kind];
      const to = channel === 'email' ? address : otp.to;
      await service.send({ ...base, requestId: channel + kind, channel, to, kind, variables });
      assert.equal(sent.at(-1).to, to);
      assert.deepEqual(sent.at(-1).variables, variables ?? {});
      if (channel === 'whatsapp') {
        assert.equal(sent.at(-1).language, approved.language);
        assert.equal(sent.at(-1).templateId, whatsapp.templates[kind].id);
      }
    }
  }
  assert.equal(sent.length, 10);
});

test('no address injection, sender override, free-form WhatsApp or unauthorised template', async () => {
  let posts = 0;
  const transport = async () => { posts++; return success; };
  const service = createMessaging({ ...opts, sms: { ...sms, transport },
    email: { ...email, transport }, whatsapp: { ...whatsapp, transport } });
  for (const change of [{ code: 123456 }, { code: '12345' }, { channel: 'whatsapp' }, { senderId: 'other' }]) {
    await assert.rejects(service.sendOtp({ ...otp, ...change }), { code: 'INVALID_MESSAGE' });
  }
  await assert.rejects(service.sendOtp({ ...otp, to: '1234' }), { code: 'INVALID_DESTINATION' });
  await assert.rejects(service.sendOtp({ ...otp, channel: 'email', to: 'a@b.example\r\nCc:x@y.org' }),
    { code: 'INVALID_DESTINATION' });
  const wrongDomain = createMessaging({ ...opts, email: { ...email, transport, from: 'a@rmz.example.invalid' } });
  await assert.rejects(wrongDomain.sendOtp({ ...otp, channel: 'email', to: 'a@b.example' }), { code: 'NOT_CONFIGURED' });
  const unapproved = createMessaging({ ...opts, whatsapp: { ...whatsapp, transport,
    templates: { pass: { ...approved, approved: false } } } });
  await assert.rejects(unapproved.send(pass), { code: 'TEMPLATE_NOT_APPROVED' });
  for (const change of [{ templateId: 'other' }, { body: 'free text' }, { kind: 'otp', channel: 'sms' },
    { variables: { ...pass.variables, code: otp.code } }, { variables: {} }]) {
    await assert.rejects(service.send({ ...pass, ...change }), { code: 'INVALID_MESSAGE' });
  }
  assert.equal(posts, 0);
});

test('FCM v1 defaults to validation with one installation, generic content and platform restrictions', async () => {
  const requests = [];
  const auth = [];
  const getAccessToken = async options => { auth.push(options); return 'synthetic-oauth'; };
  const transport = async (url, options) => { requests.push({ url, ...options }); return Response.json({}); };
  const service = createMessaging({ ...opts, push: { ...push, transport, getAccessToken } });
  for (const platform of ['android', 'ios']) {
    const request = { ...device, platform, requestId: platform + '-request' };
    assert.deepEqual(await service.send(request), { status: 'validated' });
    assert.deepEqual(await service.send(request), { status: 'validated' });
    const posted = requests.at(-1);
    assert.equal(posted.url, 'https://fcm.googleapis.com/v1/projects/rmz-campus-dev/messages:send');
    assert.equal(posted.method, 'POST');
    assert.equal(posted.redirect, 'error');
    assert.ok(posted.signal instanceof AbortSignal);
    assert.deepEqual(posted.headers, { Authorization: 'Bearer synthetic-oauth', 'Content-Type': 'application/json' });
    assert.deepEqual(auth.at(-1), { scope: 'https://www.googleapis.com/auth/firebase.messaging' });
    const notification = { title: 'RMZ Campus', body: 'Open the app to view your update.' };
    const target = platform === 'android' ? {
      android: { restricted_package_name: push.androidPackage, ttl: '300s', notification },
    } : {
      apns: { headers: { 'apns-topic': push.iosBundleId, 'apns-push-type': 'alert', 'apns-priority': '10',
        'apns-expiration': '1800000300' }, payload: { aps: { alert: notification } } },
    };
    assert.deepEqual(JSON.parse(posted.body), { validate_only: true, message: { fid: device.to, ...target } });
  }
  assert.equal(requests.length, 2);
});

test('push rejects malformed configuration, wrong scope, credentials, topics, private content and stale events', async () => {
  let posts = 0;
  const transport = async () => { posts++; return Response.json(message); };
  const configure = config => createMessaging({ ...opts, push: { ...push, transport, ...config } });
  for (const change of [{ projectId: 'rmz-campus-dev/extra' }, { transport: undefined }, { validateOnly: 'false' },
    { androidPackage: '' }, { getAccessToken: null }]) {
    await assert.rejects(configure(change).send(device), { code: 'NOT_CONFIGURED' });
  }
  for (const change of [{ platform: 'web' }, { to: '' }, { to: ' ' }]) {
    await assert.rejects(configure().send({ ...device, ...change }), { code: 'INVALID_DESTINATION' });
  }
  for (const change of [{ data: { code: otp.code } }, { topic: 'campus' }, { validateOnly: false }, { kind: 'otp' }]) {
    await assert.rejects(configure().send({ ...device, ...change }), { code: 'INVALID_MESSAGE' });
  }
  await assert.rejects(configure().send({ ...device, campusId: 'campus-B' }), { code: 'SCOPE_DENIED' });
  for (const getAccessToken of [async () => 'token\r\n', async () => { throw new Error('secret'); }]) {
    await assert.rejects(configure({ getAccessToken }).send(device), { code: 'AUTH_FAILED', message: 'AUTH_FAILED' });
  }
  let now = start;
  const getAccessToken = async () => { now = device.expiresAt; return 'synthetic'; };
  const slow = createMessaging({ ...scope, now: () => now, push: { ...push, transport, getAccessToken } });
  await assert.rejects(slow.send(device), { code: 'EXPIRED' });
  assert.equal(posts, 0);
});

test('synthetic FCM send mode requires a valid message receipt and never resubmits an ambiguous send', async () => {
  const unregistered = { error: { details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError',
    errorCode: 'UNREGISTERED' }] } };
  for (const [status, body, code] of [
    [200, message], [200, {}, 'OUTCOME_UNKNOWN'], [200, { name: 'projects/other/messages/1' }, 'OUTCOME_UNKNOWN'],
    [404, unregistered, 'UNREGISTERED'], [404, {}, 'REJECTED'], [403, {}, 'REJECTED'],
    [429, {}, 'THROTTLED'], [503, {}, 'OUTCOME_UNKNOWN'], [0, {}, 'OUTCOME_UNKNOWN'],
  ]) {
    const requests = [];
    const transport = async (_url, options) => {
      requests.push(JSON.parse(options.body));
      if (!status) throw new Error(device.to);
      return Response.json(body, { status });
    };
    const service = createMessaging({ ...opts, push: { ...push, transport, validateOnly: false } });
    for (let i = 0; i < 2; i++) {
      if (code) await assert.rejects(service.send(device), { code, message: code });
      else assert.deepEqual(await service.send(device), success);
    }
    assert.equal(requests.length, 1);
    assert.equal(requests[0].validate_only, false);
  }
});
