import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { afterEach, expect, test, vi } from 'vitest';
import { companyRelay, failureHeader, host, portals, relay, signatureHeader, staffRelay, tenantRelay } from './otp.ts';
import { createOtpSender } from './sender.ts';
import { handleRequest } from './worker.ts';

const secret = randomBytes(32).toString('hex');
const email = 'tester@example.invalid';
const companyDomain = 'headrun.com';
const staffPortals = ['security', 'parking-valet', 'delivery-runner', 'facilities', 'front-office', 'partner'];
const grant = () => 'staff-' + randomBytes(32).toString('hex');
const first = 'pilot.one+test@headrun.com', second = 'pilot_two-2@headrun.com';
const invalidRecipients = [
  'employee@sub.headrun.com', 'employee@headrun.com.invalid', 'employee@notheadrun.com', 'employee@headrun.ai',
  'employee@headrun.com.', 'employee@headrun.COM', 'Employee@headrun.com', ' employee@headrun.com', first + ' ',
  first + '\r\nBcc: ' + second, 'user\n@headrun.com', 'user\0@headrun.com', first + ',' + second, first + ';' + second,
  'name <' + first + '>', 'a@b@headrun.com', 'a..b@headrun.com', 'a.@headrun.com', '.a@headrun.com', '@headrun.com',
  'ü@headrun.com', 'test@headrun。com', 'a'.repeat(65) + '@headrun.com',
];
const code = '000123';
const message = { to: email, portal: 'customer', code, expiresInMinutes: 5 };
const timestamped = () => ({ portal: 'customer', code, expiresInMinutes: 5, issued: Date.now(), nonce: randomUUID() });

function services() {
  const seen = new Set<string>();
  return {
    origin: 'https://synthetic-region.a.run.app', originSecret: randomBytes(32).toString('hex'),
    relaySecret: secret, email,
    async claim(nonce: string) {
      if (seen.has(nonce)) return false;
      seen.add(nonce);
      return true;
    },
    cookies: (headers: Headers) => headers.getSetCookie(),
    send: vi.fn(async (_: { to: string; text: string; html: string }) => ({ messageId: 'accepted' })),
  };
}

function signed(body = JSON.stringify(timestamped()), path: string = relay, address = email) {
  const signature = createHmac('sha256', secret)
    .update(['rmz-headrun-otp-v1', 'POST', relay, address, body].join('\n')).digest('hex');
  return new Request(path, { method: 'POST', body, headers: {
    'content-type': 'application/json', [signatureHeader]: signature,
  } });
}

// Build envelopes independently of the sender to exercise the Worker contract.
function companySigned(body: string, path: string = companyRelay, invited = email) {
  const signature = createHmac('sha256', secret).update([
    'rmz-headrun-otp-v2', 'POST', companyRelay, 'headrun', 'headrun-pilot', 'customer', companyDomain, invited, body,
  ].join('\n')).digest('hex');
  return new Request(path, { method: 'POST', body, headers: {
    'content-type': 'application/json', [signatureHeader]: signature,
  } });
}

function staffSigned(body: string, path: string = staffRelay) {
  const signature = createHmac('sha256', secret).update([
    'rmz-headrun-otp-v2', 'POST', staffRelay, 'headrun', 'headrun-pilot', 'staff', companyDomain, email, body,
  ].join('\n')).digest('hex');
  return new Request(path, { method: 'POST', body, headers: {
    'content-type': 'application/json', [signatureHeader]: signature,
  } });
}

function tenantSigned(body: string, recipient = first) {
  const signature = createHmac('sha256', secret).update([
    'rmz-headrun-otp-v2', 'POST', tenantRelay, 'headrun', 'headrun-pilot', 'tenant', companyDomain, recipient, email, body,
  ].join('\n')).digest('hex');
  return new Request(tenantRelay, { method: 'POST', body, headers: {
    'content-type': 'application/json', [signatureHeader]: signature,
  } });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('the server sender reaches only its fixed reviewer and accepts only the exact acknowledgement', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const env = services();
  const transport = vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe(relay);
    expect(init.redirect).toBe('error');
    expect(init.cache).toBe('no-store');
    expect(init.body).not.toContain(email);
    return handleRequest(new Request(url, init), env);
  });
  vi.stubGlobal('fetch', transport);
  const sendCode = createOtpSender({ secret, email });
  for (const portal of portals) await sendCode({ ...message, portal });
  expect(error).not.toHaveBeenCalled();
  expect(env.send).toHaveBeenCalledTimes(10);
  for (const [mail] of env.send.mock.calls) {
    expect(mail).toEqual({
      to: email, from: 'login@rmz-mail.headrun.ai', subject: 'Your RMZ Campus pilot code',
      text: expect.stringContaining(code), html: expect.stringContaining(code),
    });
  }
  for (const change of [
    { to: 'other@example.invalid' }, { code: '00012x' }, { code: '1234567' },
    { portal: 'unknown' }, { expiresInMinutes: 6 }, { subject: 'override' },
  ]) await expect(sendCode({ ...message, ...change })).rejects.toThrow('unconfirmed');
  expect(transport).toHaveBeenCalledTimes(10);
  transport.mockResolvedValueOnce(new Response(null, { status: 200 }));
  await expect(sendCode(message)).rejects.toThrow('unconfirmed');
  expect(transport).toHaveBeenCalledTimes(11);
});

test('the upgraded edge accepts the old sender and independent signed Customer deliveries in parallel', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const env = { ...services(), companyDomain };
  const claim = vi.spyOn(env, 'claim');
  expect((await handleRequest(signed(), env)).status).toBe(204);
  const transport = vi.fn(async (url: string, init: RequestInit) => handleRequest(new Request(url, init), env));
  vi.stubGlobal('fetch', transport);
  const send = createOtpSender({ secret, email, companyDomain });
  const longest = 'a'.repeat(64) + '@headrun.com';
  const messages = [
    { ...message, to: first, code: '001111' }, { ...message, to: second, code: '002222' },
    { ...message, to: longest, code: '003333' }, { ...message, portal: 'admin', code: '004444' },
  ];
  await Promise.all(messages.map(value => send(value)));
  expect(env.send).toHaveBeenCalledTimes(messages.length + 1);
  for (const { to, code, portal } of messages) {
    const mail = env.send.mock.calls.find(([value]) => value.to === to && value.text.includes(code))?.[0];
    expect(mail?.text).toContain('(' + portal + ')');
    expect(mail?.html).toContain('<strong>' + code + '</strong>');
  }
  for (const [url, init] of transport.mock.calls) {
    const body = String(init.body);
    const payload = JSON.parse(body);
    expect(url).toBe(payload.portal === 'admin' ? relay : companyRelay);
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', cache: 'no-store' });
    expect(Object.keys(init.headers!)).toEqual(['content-type', signatureHeader]);
    expect(body.length).toBeLessThanOrEqual(256);
    expect(body).not.toContain(email);
  }
  expect(new Set(claim.mock.calls.map(([nonce]) => nonce)).size).toBe(messages.length + 1);
  expect(error).not.toHaveBeenCalled();
});

test('the sender requires explicit company opt-in and only accepts canonical Customer challenges', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const transport = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', transport);
  expect(() => createOtpSender({ secret, email, companyDomain: 'other.invalid' })).toThrow('Invalid pilot company domain');
  await expect(createOtpSender({ secret, email })({ ...message, to: first })).rejects.toThrow('unconfirmed');
  const send = createOtpSender({ secret, email, companyDomain });
  for (const change of [
    ...invalidRecipients.map(to => ({ to })),
    ...portals.filter(portal => portal !== 'customer').map(portal => ({ portal })),
    { subject: 'override' }, { code: '1234' }, { expiresInMinutes: 6 },
  ]) await expect(send({ ...message, to: first, ...change })).rejects.toThrow('unconfirmed');
  expect(transport).not.toHaveBeenCalled();
  for (const entry of error.mock.calls)
    expect(entry).toEqual([JSON.stringify({ severity: 'ERROR', message: 'PILOT_OTP_REQUEST_INVALID' })]);
});

test('neither a signed message nor a browser can widen the company recipient or portal policy', async () => {
  const env = { ...services(), companyDomain };
  const claim = vi.spyOn(env, 'claim');
  const origin = vi.fn();
  vi.stubGlobal('fetch', origin);
  const data = { ...timestamped(), to: first };
  const raw = JSON.stringify(data);
  expect((await handleRequest(companySigned(raw), services())).status).toBe(403);
  expect((await handleRequest(companySigned(raw), { ...env, companyDomain: 'other.invalid' })).status).toBe(403);
  expect((await handleRequest(companySigned(raw, companyRelay, first), { ...env, email: first })).status).toBe(400);
  const altered = new Request(companyRelay, {
    method: 'POST', headers: companySigned(raw).headers, body: raw.replace(first, second),
  });
  for (const request of [
    new Request(companyRelay, { method: 'POST', body: raw }), altered,
    companySigned(raw, relay), signed(raw, companyRelay), companySigned(raw, companyRelay, second),
    companySigned(raw, companyRelay + '?to=other'), companySigned(raw, companyRelay + '/'),
    ...['cookie', 'origin', 'content-encoding'].map(name => {
      const request = companySigned(raw);
      request.headers.set(name, 'browser');
      return request;
    }),
    companySigned(raw.replace('{', '{"to":"' + second + '",')), companySigned(raw + ' '),
    companySigned('null'), companySigned('[]'), companySigned('x'.repeat(257)), companySigned(JSON.stringify(timestamped())),
    ...[
      ...[...invalidRecipients, '', [first], null, 7].map(to => ({ to })),
      ...portals.filter(portal => portal !== 'customer').map(portal => ({ portal })),
      { cc: second }, { text: 'custom' }, { tenant: 'other' }, { campus: 'other' }, { portal: 'unknown' },
      { code: '1234ee' }, { expiresInMinutes: 60 }, { issued: Date.now() - 31_000 }, { nonce: 'malformed' },
    ].map(change => companySigned(JSON.stringify({ ...data, ...change }))),
  ]) {
    const reply = await handleRequest(request, env);
    expect([400, 403]).toContain(reply.status);
    expect(reply.headers.get('cache-control')).toBe('private, no-store');
    expect(reply.headers.has(failureHeader)).toBe(false);
    expect(await reply.text()).toBe('');
  }
  expect(claim).not.toHaveBeenCalled();
  expect(env.send).not.toHaveBeenCalled();
  expect(origin).not.toHaveBeenCalled();
});

test('a company nonce is spent across recipients and versions even if a provider failure contains private data', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const env = { ...services(), companyDomain };
  const data = timestamped();
  const body = JSON.stringify({ ...data, to: first });
  const replies = await Promise.all([companySigned(body), companySigned(body)].map(req => handleRequest(req, env)));
  expect(replies.map(reply => reply.status).sort()).toEqual([204, 409]);
  expect((await handleRequest(companySigned(JSON.stringify({ ...data, to: second })), env)).status).toBe(409);
  expect((await handleRequest(signed(JSON.stringify(data)), env)).status).toBe(409);
  env.send.mockRejectedValueOnce(Object.assign(new Error(first + code), { code: first }));
  const outcomes: Response[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const response = await handleRequest(new Request(url, init), env);
    outcomes.push(response, await handleRequest(new Request(url, init), env));
    return response;
  }));
  await expect(createOtpSender({ secret, email, companyDomain })({ ...message, to: first }))
    .rejects.toThrow('Pilot code delivery unconfirmed');
  expect(outcomes.map(response => response.status)).toEqual([502, 409]);
  for (const reply of [...replies, ...outcomes]) {
    expect(await reply.text()).toBe('');
    const headers = JSON.stringify(Object.fromEntries(reply.headers));
    expect(headers).not.toContain(first);
    expect(headers).not.toContain(code);
  }
  expect(error.mock.calls).toEqual([[JSON.stringify({ severity: 'ERROR', message: 'PILOT_OTP_MAIL_PROVIDER_ERROR' })]]);
  expect(env.send).toHaveBeenCalledTimes(2);
});

test('only an opted-in sender can attest a named staff duty for its own portal and mailbox', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const env = { ...services(), companyDomain, staffEnabled: true };
  const transport = vi.fn(async (url: string, init: RequestInit) => handleRequest(new Request(url, init), env));
  vi.stubGlobal('fetch', transport);
  const send = createOtpSender({ secret, email, companyDomain, staffEnabled: true });
  const to = 'a'.repeat(64) + '@headrun.com';
  const staff = { ...message, to, portal: 'security', staffGrantId: grant() };
  expect(() => createOtpSender({ secret, email, staffEnabled: true })).toThrow('Missing staff company domain');
  await expect(createOtpSender({ secret, email, companyDomain })(staff)).rejects.toThrow('unconfirmed');
  for (const change of [
    { to: email }, { to: 'duty@other.invalid' }, { portal: 'customer' }, { portal: 'admin' }, { portal: 'tenant' },
    { portal: 'visitor' }, { portal: 'other' }, { staffGrantId: '' }, { staffGrantId: 'staff-' + 'g'.repeat(64) },
    { staffGrantId: grant() + 'a' }, { staffGrantId: 'pilot-guard-gate-a' }, { role: 'admin' },
  ]) await expect(send({ ...staff, ...change })).rejects.toThrow('unconfirmed');
  for (const portal of staffPortals) await expect(send({ ...message, to, portal })).rejects.toThrow('unconfirmed');
  expect(transport).not.toHaveBeenCalled();
  error.mockClear();
  for (const portal of staffPortals) {
    const staffGrantId = grant();
    await send({ ...staff, portal, staffGrantId });
    const [url, init] = transport.mock.calls.at(-1)!;
    expect(url).toBe(staffRelay);
    expect(String(init.body).length).toBeLessThanOrEqual(256);
    expect(JSON.parse(String(init.body))).toEqual([portal, code, 5, expect.any(Number), expect.any(String), to, staffGrantId]);
    const mail = env.send.mock.calls.at(-1)![0];
    expect(mail.to).toBe(to);
    expect(mail.text).toContain('(' + portal + ')');
    expect(JSON.stringify(mail)).not.toContain(staffGrantId);
  }
  expect(error).not.toHaveBeenCalled();
  expect(env.send).toHaveBeenCalledTimes(staffPortals.length);
});

test('a valid staff signature binds the duty, portal, recipient and shared one-use nonce', async () => {
  const env = { ...services(), companyDomain, staffEnabled: true };
  const claim = vi.spyOn(env, 'claim');
  const otp = timestamped(), duty = grant();
  const body = (portal = 'security', to = first, id = duty) =>
    JSON.stringify([portal, code, 5, otp.issued, otp.nonce, to, id]);
  const raw = body();
  for (const flags of [{ companyDomain }, { staffEnabled: true }, { companyDomain: 'example.invalid', staffEnabled: true }])
    expect((await handleRequest(staffSigned(raw), { ...services(), ...flags })).status).toBe(403);
  for (const request of [
    companySigned(raw, staffRelay), staffSigned(raw, companyRelay), staffSigned(raw, relay), signed(raw, staffRelay),
    staffSigned('null'), staffSigned(raw + ' '), staffSigned(raw.replace(']', ',"more"]')),
    staffSigned(JSON.stringify({ ...otp, to: first, staffGrantId: duty })), staffSigned(body('security', email)),
    staffSigned(body('security', first, '')), staffSigned(body('security', first, 'admin-' + 'a'.repeat(64))),
    ...invalidRecipients.map(to => staffSigned(body('security', to))),
    ...['customer', 'tenant', 'admin', 'visitor', 'unapproved'].map(portal => staffSigned(body(portal))),
    ...[body('partner'), body('security', second), body('security', first, grant())].map(changed =>
      new Request(staffRelay, { method: 'POST', headers: staffSigned(raw).headers, body: changed })),
  ]) {
    const result = await handleRequest(request, env);
    expect([400, 403]).toContain(result.status);
    expect(await result.text()).toBe('');
  }
  expect(claim).not.toHaveBeenCalled();
  expect(env.send).not.toHaveBeenCalled();
  expect((await handleRequest(staffSigned(raw), env)).status).toBe(204);
  expect((await handleRequest(staffSigned(raw), env)).status).toBe(409);
  expect((await handleRequest(companySigned(JSON.stringify({ ...otp, to: first })), env)).status).toBe(409);
  expect((await handleRequest(staffSigned(body('partner', second, grant())), env)).status).toBe(409);
  expect(env.send).toHaveBeenCalledOnce();
});

test('Tenant OTP needs the same distinct, pre-provisioned administrator on both ends', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const env = { ...services(), companyDomain, firstAdministratorEmail: first };
  const transport = vi.fn(async (url: string, init: RequestInit) => handleRequest(new Request(url, init), env));
  vi.stubGlobal('fetch', transport);
  const send = createOtpSender({ secret, email, companyDomain, firstAdministratorEmail: first });
  const challenge = { ...message, portal: 'tenant', to: first };
  for (const options of [
    { firstAdministratorEmail: first }, { companyDomain, firstAdministratorEmail: 'tenant@other.invalid' },
    { companyDomain, firstAdministratorEmail: first, email: first },
  ]) expect(() => createOtpSender({ secret, email, ...options })).toThrow('Invalid pilot first administrator');
  await expect(createOtpSender({ secret, email, companyDomain, staffEnabled: true })(challenge)).rejects.toThrow('unconfirmed');
  for (const change of [{ to: second }, { portal: 'admin' }, { portal: 'visitor' }, { staffGrantId: grant() }])
    await expect(send({ ...challenge, ...change })).rejects.toThrow('unconfirmed');
  expect(transport).not.toHaveBeenCalled();
  const otp = { ...timestamped(), portal: 'tenant' };
  const raw = JSON.stringify(otp);
  for (const config of [
    { companyDomain }, { firstAdministratorEmail: first }, { companyDomain, firstAdministratorEmail: second },
    { companyDomain, firstAdministratorEmail: first, email: first },
  ]) expect((await handleRequest(tenantSigned(raw), { ...services(), ...config })).status).toBe(403);
  for (const req of [
    signed(raw, tenantRelay), companySigned(raw, tenantRelay), tenantSigned(raw, second),
    tenantSigned(JSON.stringify({ ...otp, to: second })), tenantSigned(JSON.stringify({ ...otp, portal: 'admin' })),
    tenantSigned(JSON.stringify({ ...otp, portal: 'customer' })),
  ]) expect([400, 403]).toContain((await handleRequest(req, env)).status);
  expect(env.send).not.toHaveBeenCalled();
  expect((await handleRequest(tenantSigned(raw), env)).status).toBe(204);
  expect((await handleRequest(tenantSigned(raw), env)).status).toBe(409);
  error.mockClear();
  await send(challenge);
  await send({ ...challenge, to: email });
  expect(transport.mock.calls.map(([url]) => url)).toEqual([tenantRelay, relay]);
  expect(JSON.stringify(transport.mock.calls)).not.toContain(first);
  expect(env.send.mock.calls.map(([value]) => value.to)).toEqual([first, first, email]);
  expect(error).not.toHaveBeenCalled();
});

test('the relay rejects spoofing, ambiguous messages, browser calls, expiry, oversized bodies and changed tester', async () => {
  const env = services();
  const origin = vi.fn();
  vi.stubGlobal('fetch', origin);
  const data = timestamped();
  const raw = JSON.stringify(data);
  const altered = signed();
  altered.headers.set(signatureHeader, '0'.repeat(64));
  const browser = signed();
  browser.headers.set('origin', host);
  const invalid = [
    new Request(relay), signed(raw, relay + '?otp'), signed(raw, host + '/_relay/other'),
    signed(raw, relay, 'other@example.invalid'), altered, browser, signed('x'.repeat(257)),
    signed(raw.replace('{', '{"code":"222222",')), signed(raw + ' '), signed('null'),
    ...[
      { to: email }, { subject: 'free text' }, { portal: 'admin\r\nBCC' }, { code: 123456 },
      { code: '01235 ' }, { expiresInMinutes: 6 }, { issued: Date.now() - 31_000 },
      { issued: Date.now() + 60_000 }, { nonce: 'reused' },
    ].map(change => signed(JSON.stringify({ ...data, ...change }))),
  ];
  for (const request of invalid) {
    const result = await handleRequest(request, env);
    expect(result.status).toBeGreaterThanOrEqual(400);
    expect(result.headers.has(failureHeader)).toBe(false);
    expect(result.headers.get('cache-control')).toBe('private, no-store');
    expect(await result.text()).toBe('');
  }
  expect(env.send).not.toHaveBeenCalled();
  expect(origin).not.toHaveBeenCalled();
});

test('only a signed, newly claimed request gets a fixed diagnostic for email failure', async () => {
  const env = services();
  const cases = [
    ['E_RECIPIENT_PLAN_RESTRICTED', 'MAIL_PLAN_RESTRICTED'],
    ['E_RECIPIENT_NOT_ALLOWED', 'MAIL_RECIPIENT_NOT_ALLOWED'],
    ['E_EMAIL_SENDING_NOT_READY', 'MAIL_SENDER_NOT_READY'],
    ['E_SENDER_DOMAIN_NOT_AVAILABLE', 'MAIL_SENDER_NOT_READY'],
    ['E_SENDER_DOMAIN_NOT_CONFIGURED', 'MAIL_SENDER_NOT_READY'],
    ['E_SENDER_NOT_VERIFIED', 'MAIL_SENDER_NOT_READY'],
    ['E_RECIPIENT_SUPPRESSED', 'MAIL_SUPPRESSED'],
    ['E_DAILY_LIMIT_EXCEEDED', 'MAIL_QUOTA'],
    ['E_RATE_LIMIT_EXCEEDED', 'MAIL_QUOTA'],
    ['E_ACCOUNT_SUSPENDED', 'MAIL_SUSPENDED'],
    [email, 'MAIL_PROVIDER_ERROR'],
  ];
  for (const [provider, safe] of cases) {
    const raw = JSON.stringify(timestamped());
    env.send.mockRejectedValueOnce(Object.assign(new Error(email + code), { code: provider }));
    const response = await handleRequest(signed(raw), env);
    expect(response.status).toBe(502);
    expect(response.headers.get(failureHeader)).toBe(safe);
    expect(await response.text()).toBe('');
    const replay = await handleRequest(signed(raw), env);
    expect(replay.status).toBe(409);
    expect(replay.headers.has(failureHeader)).toBe(false);
  }
  const unavailable = await handleRequest(signed(), { ...env, claim: async () => { throw new Error(email); } });
  expect(unavailable.status).toBe(424);
  expect(unavailable.headers.has(failureHeader)).toBe(false);
  expect(await unavailable.text()).toBe('');
  const missing = await handleRequest(signed(), { ...env, send: undefined });
  expect(missing.headers.get(failureHeader)).toBe('MAIL_BINDING_UNAVAILABLE');
  expect(env.send).toHaveBeenCalledTimes(cases.length);
});

test('the Cloud Run sender emits exactly one fixed stderr entry, ignoring raw failures and untrusted headers', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const transport = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', transport);
  const sender = createOtpSender({ secret, email });
  const denied = async (reason: string) => {
    error.mockClear();
    await expect(sender(message)).rejects.toThrow('Pilot code delivery unconfirmed');
    expect(error.mock.calls).toEqual([[JSON.stringify({ severity: 'ERROR', message: 'PILOT_OTP_' + reason })]]);
  };
  for (const [status, header, reason] of [
    [400, email, 'RELAY_INVALID'], [403, 'MAIL_QUOTA', 'RELAY_DENIED'], [409, email, 'NONCE_REJECTED'],
    [424, email, 'NONCE_UNAVAILABLE'], [502, 'MAIL_PLAN_RESTRICTED', 'MAIL_PLAN_RESTRICTED'],
    [502, email + code, 'RELAY_UNCONFIRMED'], [503, email, 'RELAY_UNAVAILABLE'], [418, secret, 'RELAY_UNEXPECTED'],
  ] as const) {
    transport.mockResolvedValueOnce(new Response(secret, { status, headers: { [failureHeader]: header } }));
    await denied(reason);
  }
  transport.mockRejectedValueOnce(new Error(email + code + secret));
  await denied('TRANSPORT_FAILED');
  expect(transport).toHaveBeenCalledTimes(9);
});

test('the same nonce is consumed once even on concurrent sends, failure, or a missing provider receipt', async () => {
  const env = services();
  const raw = JSON.stringify(timestamped());
  const results = await Promise.all([signed(raw), signed(raw)].map(req => handleRequest(req, env)));
  expect(results.map(result => result.status).sort()).toEqual([204, 409]);
  expect(env.send).toHaveBeenCalledOnce();
  env.send.mockRejectedValueOnce(new Error('private details')).mockResolvedValueOnce({ messageId: '' });
  for (let i = 0; i < 2; i++) {
    const body = JSON.stringify(timestamped());
    const result = await handleRequest(signed(body), env);
    expect(result.status).toBe(502);
    expect(result.headers.get(failureHeader)).toBe(i === 0 ? 'MAIL_PROVIDER_ERROR' : 'MAIL_UNCONFIRMED');
    expect(await result.text()).toBe('');
    expect((await handleRequest(signed(body), env)).status).toBe(409);
  }
  expect(env.send).toHaveBeenCalledTimes(3);
});

test('the proxy pins the origin and forwards the pilot credential and API preconditions only', async () => {
  const env = services();
  const pair = '__Host-rmz-session-customer=' + 's'.repeat(43);
  const secure = '; Path=/; HttpOnly; SameSite=Strict; Max-Age=';
  const response = new Response('payload', { headers: {
    'x-rmz-origin-secret': env.originSecret, 'x-csrf-token': 'returned', 'cache-control': 'public',
    'access-control-allow-origin': '*', 'refresh': '0; url=https://other.invalid/', 'x-correlation-id': 'abc',
    [failureHeader]: 'MAIL_QUOTA',
  } });
  const issued = [pair + secure + '28800; Secure', '__Host-rmz-challenge-customer=' + secure + '0; Secure'];
  for (const value of issued) response.headers.append('set-cookie', value);
  const fetcher = vi.fn(async (_url: string, _init: RequestInit) => response);
  vi.stubGlobal('fetch', fetcher);
  const kept = {
    'content-type': 'application/json', origin: host, 'sec-fetch-site': 'same-origin', 'x-csrf-token': 'csrf',
    'x-rmz-grant-id': 'grant', 'x-rmz-session-id': 'session', 'idempotency-key': 'one',
    'x-tenant-id': 'headrun', 'x-campus-id': 'headrun-pilot', 'x-correlation-id': 'abc',
  };
  const request = new Request(host + '//other.invalid/api?a=b', {
    method: 'POST', body: '{}', headers: {
      ...kept, cookie: 'unrelated=1; ' + pair + '; rmz-local-session-customer=secret',
      authorization: 'Bearer external', 'x-rmz-origin-secret': 'forged', 'cf-connecting-ip': '192.0.2.5',
      'x-forwarded-for': '192.0.2.7', 'x-rmz-client-ip': '192.0.2.7', 'x-rmz-delegation': 'forged',
      [signatureHeader]: 'forged',
    },
  });
  const result = await handleRequest(request, env);
  const [url, init] = fetcher.mock.calls[0];
  expect(url).toBe(env.origin + '//other.invalid/api?a=b');
  expect(init).toMatchObject({ method: 'POST', redirect: 'manual', cache: 'no-store' });
  expect(await new Response(init.body).text()).toBe('{}');
  expect(Object.fromEntries(new Headers(init.headers))).toEqual({
    ...kept, cookie: pair, 'x-rmz-origin-secret': env.originSecret, 'x-rmz-client-ip': '192.0.2.5',
  });
  expect(result.headers.getSetCookie()).toEqual(issued);
  expect(result.headers.get('x-csrf-token')).toBe('returned');
  expect(result.headers.get('x-correlation-id')).toBe('abc');
  for (const name of ['access-control-allow-origin', 'refresh', 'x-rmz-origin-secret', failureHeader])
    expect(result.headers.has(name)).toBe(false);
  expect(result.headers.get('cache-control')).toBe('private, no-store');
  expect(result.headers.get('cdn-cache-control')).toBe('no-store');
  expect(await result.text()).toBe('payload');
});

test('the proxy preserves guest and staff requests without letting a caller set origin credentials', async () => {
  const env = { ...services(), companyDomain, staffEnabled: true };
  const transport = vi.fn<typeof fetch>().mockImplementation(async () => new Response('{}'));
  vi.stubGlobal('fetch', transport);
  const uuid = randomUUID();
  const headers = {
    'x-rmz-grant-id': 'grant', 'x-rmz-session-id': uuid, 'x-csrf-token': 'csrf',
    'x-tenant-id': 'headrun', 'x-campus-id': 'headrun-pilot',
    'content-type': 'application/json', origin: host, 'sec-fetch-site': 'same-origin',
  };
  for (const [path, portal, body] of [
    ['/invitation', '', ''], ['/_entry/guest.js', '', ''],
    ['/_pilot/customer/guest-link', 'customer', JSON.stringify({ id: uuid })],
    ['/_pilot/visitor/redeem', '', JSON.stringify({ proof: randomBytes(92).toString('base64url') })],
    ['/_auth/admin/staff', 'admin', ''], ['/_auth/admin/staff', 'admin', JSON.stringify({ operationId: uuid })],
    ['/_auth/admin/staff/' + uuid, 'admin', ''],
  ]) {
    const cookie = portal ? '__Host-rmz-session-' + portal + '=' + 'x'.repeat(portal === 'admin' ? 43 : 123) : '';
    const method = body ? 'POST' : 'GET';
    const request = new Request(host + path, {
      method, body: body || null, headers: { ...headers, cookie, 'x-rmz-origin-secret': 'forged', [signatureHeader]: 'bad' },
    });
    const result = await handleRequest(request, env);
    expect(result.status).toBe(200);
    const [destination, init] = transport.mock.calls.at(-1)!;
    expect(destination).toBe(env.origin + path);
    expect(init!.method).toBe(method);
    expect(await new Response(init!.body).text()).toBe(body);
    expect(Object.fromEntries(new Headers(init!.headers))).toEqual({
      ...headers, ...(cookie ? { cookie } : {}), 'x-rmz-origin-secret': env.originSecret,
    });
  }
});

test('auth maintenance pauses only new challenge or session POSTs before the host or mail provider', async () => {
  const env = { ...services(), authMaintenance: true };
  const transport = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', transport);
  for (const path of [
    ...portals.flatMap(portal => ['request', 'verify'].map(action => '/_auth/' + portal + '/' + action)),
    '/_auth/customer/employer-code', '/_pilot/visitor/redeem', '/_auth/customer/request?alternate',
    '/_AUTH/CUSTOMER/VERIFY/', '//_auth//partner///request/', '/%5fa%75th/cust%6fmer/v%65rify',
    '/_auth%2Fcustomer%2Frequest', '/_auth%5ccustomer%5cverify', '/_auth/customer/verify;alias',
    '/_auth/customer/a%2F..%2Frequest', '/_auth/customer/%2576erify', '/_auth/customer/employer%2Dcode',
    '/%5fpilot//visitor/%72edeem/', '/_auth/tenant/verify%3Ftest',
  ]) {
    const request = new Request(host + path, { method: 'POST', body: '{"credential":"private"}' });
    const response = await handleRequest(request, env);
    expect(response.status, path).toBe(503);
    expect(response.headers.get('retry-after')).toBe('30');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.has('set-cookie')).toBe(false);
    expect(await response.json()).toEqual({ ok: false });
    expect(request.bodyUsed).toBe(false);
  }
  expect(transport).not.toHaveBeenCalled();
  expect(env.send).not.toHaveBeenCalled();
  expect((await handleRequest(signed(), env)).status).toBe(204);
  expect(env.send).toHaveBeenCalledOnce();
});

test('maintenance preserves open sessions, staff and global sign-out, and normal forwarding when disabled', async () => {
  const env = { ...services(), authMaintenance: true, companyDomain, staffEnabled: true };
  const session = '__Host-rmz-session-security=';
  const cookie = session + randomBytes(92).toString('base64url');
  const clear = session + '; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=0';
  const transport = vi.fn<typeof fetch>(async url => new Response('{}', {
    headers: String(url).endsWith('/logout') ? { 'set-cookie': clear } : {},
  }));
  vi.stubGlobal('fetch', transport);
  for (const [method, path] of [
    ['GET', '/customer'], ['GET', '/_auth/customer/request'], ['HEAD', '/invitation'],
    ['GET', '/_auth/session'], ['GET', '/_auth/security/session'], ['GET', '/_pilot/security/context'],
    ['POST', '/_auth/logout'], ['POST', '/_auth/security/logout'], ['POST', '/_auth/admin/staff'],
    ['POST', '/_auth/tenant/employer-code'], ['POST', '/_pilot/customer/guest-link'],
    ['POST', '/_pilot/customer/api/v1/repair/request'], ['POST', '/_pilot/security/api/v1/verify'],
  ]) {
    const response = await handleRequest(new Request(host + path, {
      method, headers: { cookie, origin: host }, body: method === 'POST' ? '{}' : null,
    }), env);
    expect(response.status, path).toBe(200);
    const [target, init] = transport.mock.calls.at(-1)!;
    expect(target).toBe(env.origin + path);
    expect(new Headers(init?.headers).get('cookie')).toBe(cookie);
    expect(response.headers.getSetCookie()).toEqual(path.endsWith('/logout') ? [clear] : []);
  }
  for (const authMaintenance of [false, undefined]) {
    const req = new Request(host + '/_auth/customer/verify', { method: 'POST', body: '{}' });
    expect((await handleRequest(req, { ...env, authMaintenance })).status).toBe(200);
  }
});

test('repair media forwards bounded JSON only on the three allowed portals, including chunked bodies', async () => {
  const env = { ...services(), companyDomain, staffEnabled: true, firstAdministratorEmail: first };
  const transport = vi.fn<typeof fetch>().mockImplementation(async () => new Response('{}', {
    headers: { 'content-type': 'application/json', 'cache-control': 'public' },
  }));
  vi.stubGlobal('fetch', transport);
  const headers = {
    'x-rmz-grant-id': 'grant', 'x-rmz-session-id': randomUUID(), 'x-csrf-token': 'csrf',
    'x-tenant-id': 'headrun', 'x-campus-id': 'headrun-pilot', origin: host, 'content-type': 'application/json',
  };
  const payload = (size: number) => '{"data":"' + 'x'.repeat(size - 11) + '"}';
  for (const [operation, limit] of [['upload', 2_800_000], ['read', 512]] as const) {
    for (const portal of ['customer', 'tenant', 'facilities']) {
      const path = '/_pilot/' + portal + '/media/' + operation;
      const cookie = '__Host-rmz-session-' + portal + '=' + randomBytes(92).toString('base64url');
      const body = payload(portal === 'customer' ? limit : 64);
      const reply = await handleRequest(new Request(host + path, {
        method: 'POST', headers: { ...headers, cookie }, body,
      }), env);
      expect(reply.status).toBe(200);
      expect(reply.headers.get('cache-control')).toBe('private, no-store');
      expect(reply.headers.get('x-content-type-options')).toBe('nosniff');
      const [destination, init] = transport.mock.calls.at(-1)!;
      expect(destination).toBe(env.origin + path);
      expect(Object.fromEntries(new Headers(init!.headers))).toEqual({
        ...headers, cookie, 'x-rmz-origin-secret': env.originSecret,
      });
      expect(await new Response(init!.body).text() === body).toBe(true);
    }
    const url = host + '/_pilot/customer/media/' + operation;
    for (const length of [undefined, '1', String(limit + 1)]) {
      const request = new Request(url, { method: 'POST', headers, body: payload(limit + 1) });
      if (length) request.headers.set('content-length', length);
      expect((await handleRequest(request, env)).status).toBe(413);
    }
  }
  for (const portal of ['visitor', 'admin', 'front-office', 'partner', 'unknown']) {
    const request = new Request(host + '/_pilot/' + portal + '/media/read', { method: 'POST', headers, body: '{}' });
    expect((await handleRequest(request, env)).status).toBe(403);
  }
  const url = host + '/_pilot/customer/media/read';
  for (const [request, status] of [
    [new Request(url, { headers }), 405],
    [new Request(url + '?file', { method: 'POST', headers, body: '{}' }), 403],
    [new Request(url, { method: 'POST', headers: { ...headers, origin: 'https://other.invalid' }, body: '{}' }), 403],
    [new Request(url, { method: 'POST', headers: { ...headers, 'content-type': 'text/plain' }, body: '{}' }), 415],
    [new Request(url, { method: 'POST', headers: { ...headers, 'content-encoding': 'gzip' }, body: '{}' }), 415],
  ] as const) expect((await handleRequest(request, env)).status).toBe(status);
  expect(transport).toHaveBeenCalledTimes(6);
});

test('Customer subject-bound cookies require company opt-in and all existing protections', async () => {
  const env = { ...services(), companyDomain };
  const token = randomBytes(92).toString('base64url');
  const session = '__Host-rmz-session-customer=' + token;
  const challenge = '__Host-rmz-challenge-customer=' + token;
  const admin = '__Host-rmz-session-admin=' + token;
  const legacy = '__Host-rmz-session-tenant=' + 'z'.repeat(43);
  const secure = '; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=';
  const responseWith = (...cookies: string[]) => {
    const headers = new Headers();
    for (const value of cookies) headers.append('set-cookie', value);
    return new Response(null, { headers });
  };
  const fetcher = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', fetcher);
  const makeRequest = () => new Request(host + '/customer', { headers: {
    cookie: [session, challenge, admin, legacy, session.slice(0, -1), challenge + 'a'].join('; '),
  } });
  const valid = [session + secure + '28800', challenge + secure + '300'];
  fetcher.mockResolvedValueOnce(responseWith(...valid));
  const result = await handleRequest(makeRequest(), env);
  expect(result.headers.getSetCookie()).toEqual(valid);
  expect(new Headers(fetcher.mock.calls[0][1]!.headers).get('cookie')).toEqual([session, challenge, legacy].join('; '));
  fetcher.mockResolvedValueOnce(responseWith(...valid));
  expect((await handleRequest(makeRequest(), services())).status).toBe(502);
  expect(new Headers(fetcher.mock.calls[1][1]!.headers).get('cookie')).toBe(legacy);
  for (const value of [
    admin + secure + '28800', challenge + secure + '28800', session + secure + '300', session + 'a' + secure + '28800',
    session.slice(0, -1) + secure + '28800', valid[0].replace('Secure; ', ''), valid[0] + '; Domain=headrun.ai',
  ]) {
    fetcher.mockResolvedValueOnce(responseWith(value));
    const denied = await handleRequest(makeRequest(), env);
    expect(denied.status).toBe(502);
    expect(denied.headers.has('set-cookie')).toBe(false);
  }
});

test('named staff cookies require both switches and a visitor link can only issue a session', async () => {
  const env = { ...services(), companyDomain, staffEnabled: true };
  const token = randomBytes(92).toString('base64url');
  const fetcher = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', fetcher);
  for (const portal of portals) {
    if (portal === 'customer') continue;
    for (const kind of ['session', 'challenge']) {
      const pair = '__Host-rmz-' + kind + '-' + portal + '=' + token;
      const secure = pair + '; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=' + (kind === 'session' ? 28800 : 300);
      const allowedGuest = portal === 'visitor' && kind === 'session';
      for (const options of [env, { ...env, staffEnabled: false }, { ...env, companyDomain: undefined },
        { ...env, firstAdministratorEmail: first }, { ...env, firstAdministratorEmail: 'not-provisioned' }]) {
        const allowed = allowedGuest || (options.staffEnabled && !!options.companyDomain && staffPortals.includes(portal))
          || (portal === 'tenant' && 'firstAdministratorEmail' in options && options.firstAdministratorEmail === first);
        fetcher.mockResolvedValueOnce(new Response(null, { headers: { 'set-cookie': secure } }));
        const result = await handleRequest(new Request(host + '/' + portal, { headers: { cookie: pair } }), options);
        expect(new Headers(fetcher.mock.calls.at(-1)![1]!.headers).get('cookie')).toBe(allowed ? pair : null);
        expect(result.status).toBe(allowed ? 200 : 502);
        expect(result.headers.getSetCookie()).toEqual(allowed ? [secure] : []);
      }
    }
  }
});

test('foreign hosts, unsafe destinations, secrets, cookies and cleartext POSTs fail closed', async () => {
  const env = services();
  const transport = vi.fn(async () => new Response(null, { status: 302, headers: { location: '/customer' } }));
  vi.stubGlobal('fetch', transport);
  const page = new Request(host + '/');
  const http = host.replace('https:', 'http:');
  expect((await handleRequest(new Request(http + '/customer'), env)).headers.get('location')).toBe(host + '/customer');
  expect((await handleRequest(new Request(http, { method: 'POST' }), env)).status).toBe(403);
  expect((await handleRequest(new Request('https://other.invalid'), env)).status).toBe(403);
  expect((await handleRequest(page, { ...env, origin: 'https://other.invalid' })).status).toBe(503);
  expect((await handleRequest(page, { ...env, originSecret: secret })).status).toBe(503);
  expect(transport).not.toHaveBeenCalled();
  expect((await handleRequest(page, env)).headers.get('location')).toBe(host + '/customer');
  for (const headers of [
    new Headers({ location: '//other.invalid/' }), new Headers({ location: 'https://other.invalid' }),
    new Headers({ location: 'javascript:alert(1)' }),
    new Headers({ 'set-cookie': '__Host-rmz-session-admin=' + 'x'.repeat(43) + '; Domain=headrun.ai' }),
    new Headers({ 'set-cookie': 'unexpected=value' }),
  ]) {
    transport.mockResolvedValueOnce(new Response(null, { status: 302, headers }));
    const denied = await handleRequest(page, env);
    expect(denied.status).toBe(502);
    expect(denied.headers.has('location')).toBe(false);
    expect(denied.headers.has('set-cookie')).toBe(false);
  }
});
