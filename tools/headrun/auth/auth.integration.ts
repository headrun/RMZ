import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Input, Output } from '@rmz/contracts';
import { domain } from '@rmz/contracts/identity-and-tenancy';
import Fastify, { type FastifyInstance } from 'fastify';
import { type Pool } from 'pg';
import { withDatabase } from '../../../tests/postgres/harness.ts';
import { createAdminPasswordVerifier, createPostgresService } from '../../../services/identity-and-tenancy/src/index.ts';
import { adminBinding, identityOptions, setupIdentity } from '../identity/index.ts';
import { withPilotDatabase } from './fixture.ts';
import { type CodeMessage, type IdentityFactor, type PilotSession, pilotCsrf, registerPilotAuth } from './index.ts';

const origin = 'https://rmz.headrun.ai';
const email = 'invited@example.invalid';
const secret = randomBytes(32).toString('hex');
const portals = {
  customer: 'employee', security: 'guard', visitor: 'visitor', admin: 'site-admin', tenant: 'tenant-admin',
  'parking-valet': 'parking', 'delivery-runner': 'runner', facilities: 'facilities', 'front-office': 'reception',
  partner: 'outlet',
};
const login = { email, intent: 'login' };
const register = { email, intent: 'register' };

function authenticator(seed: Buffer, clock: number) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(clock / 30_000)));
  const mac = createHmac('sha256', seed).update(counter).digest();
  return String((mac.readUInt32BE(mac[31] & 15) & 0x7fffffff) % 100_000_000).padStart(8, '0');
}

function post(app: FastifyInstance, path: string, payload: Record<string, unknown>, cookie = '',
  headers: Record<string, string> = {}) {
  return app.inject({
    method: 'POST', url: '/_auth/' + path,
    headers: { origin, cookie, 'content-type': 'application/json', ...headers }, payload,
  });
}

async function state(app: FastifyInstance, cookie: string, portal = '') {
  const response = await app.inject({
    method: 'GET', url: '/_auth/' + (portal ? portal + '/' : '') + 'session', headers: { cookie },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.match(response.headers['cache-control'] as string, /no-store/);
  return response.json();
}

function getCookie(response: { cookies: { name: string; value: string }[] }) {
  const active = response.cookies.filter(c => c.value);
  assert.equal(active.length, 1);
  return active[0].name + '=' + active[0].value;
}

// Only the federation boundary is stubbed. This exercises the caller's refusal
// and recovery handling, not the separate S01 cryptographic verification suite.
function factorFixture(): IdentityFactor & { seen: Map<string, string>; failCleanup: boolean } {
  const seen = new Map<string, string>();
  const challenges = new Map<string, string>();
  return {
    seen, failCleanup: false,
    async issueEmployerCode() { throw new Error('Unexpected issue'); },
    async verifyEmployerCode() { throw new Error('Unexpected code sign-in'); },
    async request(portal, deliver) {
      const challengeId = randomUUID();
      await deliver({ challengeId, otp: '051423', expiresAt: Date.now() + 300000 });
      challenges.set(challengeId, portal);
    },
    async verify(portal, { challengeId, otp, password, totp }) {
      const customer = portal === 'customer';
      if (challenges.get(challengeId) !== portal || otp !== '051423' ||
        (customer ? password || totp : password !== 'synthetic-admin-only' || totp !== '01234567'))
        throw Object.assign(new Error('Synthetic refusal'), { code: 'UNAUTHENTICATED' });
      challenges.delete(challengeId);
      const sessionId = randomUUID();
      seen.set(sessionId, portal);
      return { sessionId, principal: customer ? 'pilot-employee' : 'pilot-administrator' };
    },
    async current(portal, sessionId) { return seen.get(sessionId) === portal; },
    async revoke(portal, sessionId) {
      if (this.failCleanup) throw new Error('Simulated upstream interruption');
      assert.equal(seen.get(sessionId), portal);
      seen.delete(sessionId);
    },
    async stepUp(_portal, sessionId, totp) { return seen.has(sessionId) && totp === '12345678'; },
  };
}

test('pilot auth, private PostgreSQL writer, real cookies and synthetic transport', async t => {
  await withPilotDatabase(async (pool, inspect, reopen) => {
    const sent: CodeMessage[] = [];
    const identity = factorFixture();
    let uncertain = false;
    const sendCode = async (message: CodeMessage) => {
      sent.push(message);
      if (uncertain) throw new Error('Synthetic mail acknowledgement lost');
    };
    const create = (runtime: Pool, overrides = {}) => {
      const app = Fastify();
      const auth = registerPilotAuth(app, {
        pool: runtime, secret, email, portals, identity, sendCode, ...overrides,
      });
      app.get('/synthetic-customer', async request =>
        ({ ok: !!await auth.current(request, 'customer') }));
      app.get('/synthetic-step', async request =>
        ({ ok: await auth.verifyStepUp(request, 'admin', '12345678') }));
      return { app, auth };
    };
    let { app, auth } = create(pool);
    const request = async (portal: string, body: typeof login & { companyCode?: string } = login) => {
      const response = await post(app, portal + '/request', body);
      assert.equal(response.statusCode, 202, response.body);
      assert.deepEqual(response.json(), { ok: true });
      assert.equal((await inspect.query(
        'SELECT 1 FROM pilot_auth.challenges WHERE portal=$1 AND delivered', [portal])).rowCount, 1);
      const message = sent.at(-1)!;
      assert.equal(message.to, email);
      assert.equal(message.portal, portal);
      assert.equal(message.expiresInMinutes, 5);
      assert.match(message.code, /^\d{6}$/);
      return { cookie: getCookie(response), code: message.code };
    };
    const verify = async (portal: string, challenge: { cookie: string; code: string }) => {
      const response = await post(app, portal + '/verify', { code: challenge.code }, challenge.cookie);
      assert.equal(response.statusCode, 200, response.body);
      assert.deepEqual(response.json(), { ok: true });
      const headers = String(response.headers['set-cookie']);
      for (const name of ['__Host-', 'HttpOnly', 'Path=/', 'SameSite=Strict', 'Secure']) assert.ok(headers.includes(name));
      assert.ok(!headers.includes('Domain='));
      return getCookie(response);
    };

    let customer = '';
    let security = '';
    let oldId = '';
    try {
      await t.test('CSRF, invalid origins, exact invite and first-registration requirements', async () => {
        assert.throws(() => create(pool, { origin: 'http://rmz.headrun.ai' }), /Invalid pilot origin/);
        assert.throws(() => create(pool, { secret: 'short' }), /Invalid pilot credentials/);
        assert.throws(() => create(pool, { identity: undefined }), /identity authority/);
        assert.throws(() => create(pool, { campus: 'other-campus' }), /Unsupported pilot campus/);
        assert.throws(() => create(pool, { portals: { ...portals, admin: 'tenant-admin' } }), /privileged assignment/);
        const badHeaders: Record<string,string>[] = [{ origin: 'null' }, { origin: 'https://elsewhere.invalid' },
          { 'sec-fetch-site': 'cross-site' }, { 'content-type': 'text/plain' }];
        for (const headers of badHeaders) {
          assert.equal((await post(app, 'customer/request', register, '', headers)).statusCode, 403);
        }
        assert.equal((await post(app, 'customer/request', { ...register, role: 'site-admin' })).statusCode, 400);
        assert.equal((await post(app, 'customer/request?code=forbidden', register)).statusCode, 400);
        for (const [portal, body] of [
          ['admin', register], ['customer', { ...register, email: 'invited+other@example.invalid' }],
          ['customer', { ...register, companyCode: 'OTHER' }], ['customer', { ...register, companyCode: '' }],
          ['customer', { ...register, companyCode: 'HEADRUN', email: 'other@example.invalid' }],
          ['customer', login], ['unassigned', register], ['security', login],
        ] as const) {
          const response = await post(app, portal + '/request', body);
          assert.equal(response.statusCode, 202);
          assert.deepEqual(response.json(), { ok: true });
          assert.ok(getCookie(response).includes('challenge-'));
        }
        assert.equal(sent.length, 0);
        assert.equal((await inspect.query('SELECT 1 FROM pilot_auth.accounts')).rowCount, 0);
      });

      await t.test('registration is atomic, delivered-code-only and browser-bound', async () => {
        const first = await request('customer', { ...register, email: email.toUpperCase(), companyCode: ' HeAdRuN ' });
        assert.equal((await inspect.query('SELECT 1 FROM pilot_auth.accounts')).rowCount, 0);
        const duplicate = await post(app, 'customer/request', register);
        assert.equal(duplicate.statusCode, 202);
        assert.equal(sent.length, 1);
        const res = await inspect.query('SELECT verifier, browser_hash, identity_challenge FROM pilot_auth.challenges');
        assert.equal(res.rows[0].verifier, null);
        assert.ok(res.rows[0].identity_challenge);
        assert.equal(first.code, '051423');
        assert.notEqual(res.rows[0].browser_hash, first.cookie.split('=')[1]);
        const body = { code: first.code };
        assert.equal((await post(app, 'customer/verify', { ...body, totp: '01234567' }, first.cookie)).statusCode, 401);
        for (const wrong of ['', getCookie(duplicate), first.cookie + '; ' + first.cookie]) {
          assert.equal((await post(app, 'customer/verify', body, wrong)).statusCode, 401);
        }
        const responses = await Promise.all([1, 2].map(() => post(app, 'customer/verify', body, first.cookie)));
        assert.deepEqual(responses.map(r => r.statusCode).sort(), [200, 401]);
        customer = getCookie(responses.find(r => r.statusCode === 200)!);
        assert.equal((await inspect.query('SELECT 1 FROM pilot_auth.accounts')).rowCount, 1);
        assert.equal((await post(app, 'customer/verify', body, first.cookie)).statusCode, 401);
        const session = await state(app, customer, 'customer');
        assert.equal(session.tenant, 'headrun');
        assert.equal(session.campus, 'headrun-pilot');
        assert.equal(session.role, 'employee');
        assert.equal(session.principal, 'pilot-employee');
        assert.equal(identity.seen.get(session.sessionId), 'customer');
        assert.equal(session.mfaVerified, false);
        assert.deepEqual(session.portals, Object.keys(portals));
        assert.ok(!JSON.stringify(session).includes(email));
        oldId = session.sessionId;
        assert.equal(await auth.currentBySessionId(oldId), true);
        assert.equal(await auth.currentBySessionId(oldId, undefined, session), true);
        for (const mismatch of [{ portal: 'security' }, { mfaVerified: true }, { expiresAtMs: session.expiresAtMs + 1 }]) {
          assert.equal(await auth.currentBySessionId(oldId, undefined, { ...session, ...mismatch }), false);
        }
        assert.equal((await state(app, customer.split('=')[0] + '=' + oldId)).authenticated, false);
        assert.equal((await state(app, customer.replace('customer', 'security'))).authenticated, false);
        assert.equal((await pool.query('SELECT * FROM pilot_auth.sessions')).rowCount, 0);
        await assert.rejects(pool.query('UPDATE pilot_auth.accounts SET disabled=false'), /permission denied/);
      });

      await t.test('restart, grant withdrawal, isolated portal credentials and logout preconditions', async () => {
        await app.close();
        pool = await reopen();
        ({ app, auth } = create(pool));
        assert.equal((await state(app, customer)).sessionId, oldId);
        security = await verify('security', await request('security'));
        assert.equal((await state(app, security)).role, 'guard');
        const other = create(pool, { portals: { customer: 'employee' } });
        try {
          const guardId = (await state(app, security)).sessionId;
          assert.equal(await other.auth.currentBySessionId(guardId), false);
          assert.equal((await state(other.app, security)).authenticated, false);
          assert.equal(await auth.currentBySessionId(guardId), true);
        } finally { await other.app.close(); }
        for (const overrides of [{ secret: randomBytes(32).toString('hex') }, { email: 'other@example.invalid' }]) {
          const alternate = create(pool, overrides);
          try { assert.equal((await state(alternate.app, customer)).authenticated, false); }
          finally { await alternate.app.close(); }
        }
        const previous = customer;
        customer = await verify('customer', await request('customer'));
        assert.equal(identity.seen.has(oldId), false);
        assert.equal((await state(app, previous)).authenticated, false);
        assert.equal(await auth.currentBySessionId(oldId), false);
        const stale = await post(app, 'customer/logout', {}, customer, { 'x-rmz-session-id': oldId });
        assert.equal(stale.statusCode, 200);
        assert.equal(stale.headers['set-cookie'], undefined);
        const before = await state(app, customer);
        const active = before.sessionId;
        const staleAction = await app.inject({ url: '/synthetic-customer',
          headers: { cookie: customer, 'x-rmz-session-id': oldId } });
        assert.equal(staleAction.json().ok, false);
        assert.equal((await state(app, customer)).idleUntilMs, before.idleUntilMs);
        const freshAction = await app.inject({ url: '/synthetic-customer',
          headers: { cookie: customer, 'x-rmz-session-id': active } });
        assert.equal(freshAction.json().ok, true);
        assert.ok((await state(app, customer)).idleUntilMs >= before.idleUntilMs);
        assert.equal((await post(app, 'customer/logout', {}, previous, { 'x-rmz-session-id': active })).statusCode, 409);
        assert.equal(await auth.currentBySessionId(active), true);
        assert.equal((await post(app, 'customer/logout', {}, customer)).statusCode, 200);
        assert.equal(await auth.currentBySessionId(active), false);
        assert.equal((await state(app, security)).authenticated, true);
      });

      await t.test('disabled account rejects pending challenges and never resurrects prior sessions', async () => {
        const visitor = await request('visitor');
        const guard = (await state(app, security)).sessionId;
        await inspect.query('UPDATE pilot_auth.accounts SET disabled=true');
        assert.equal(await auth.currentBySessionId(guard), false);
        const check = () => post(app, 'visitor/verify', { code: visitor.code }, visitor.cookie);
        assert.equal((await check()).statusCode, 401);
        await inspect.query('UPDATE pilot_auth.accounts SET disabled=false');
        assert.equal((await check()).statusCode, 401);
        assert.equal(await auth.currentBySessionId(guard), false);
        await inspect.query("UPDATE pilot_auth.challenges SET issued_at=now()-interval '61 seconds'");
        const fresh = await request('visitor');
        const cookie = await verify('visitor', fresh);
        const expires = (await state(app, cookie)).expiresAtMs;
        assert.ok(expires <= Math.ceil((Date.now() + 19800000) / 86400000) * 86400000 - 19800000);
        await inspect.query("UPDATE pilot_auth.sessions SET idle_until=now()-interval '1 second'");
        assert.equal((await state(app, cookie)).authenticated, false);
      });

      await t.test('privileged MFA uses exactly one S01 challenge, step-up and fail-closed remote cleanup', async () => {
        const before = sent.length;
        const challenge = await request('admin');
        assert.equal(sent.length, before + 1);
        const { cookie, code } = challenge;
        assert.equal(code, '051423');
        assert.equal((await post(app, 'admin/verify', { code }, cookie)).statusCode, 401);
        const admin = { code, password: 'synthetic-admin-only', totp: '01234567' };
        assert.equal((await post(app, 'admin/verify', { ...admin, totp: '00000000' }, cookie)).statusCode, 401);
        const response = await post(app, 'admin/verify', admin, cookie);
        assert.equal(response.statusCode, 200, response.body);
        const credential = getCookie(response);
        const active = await state(app, credential);
        assert.equal(active.mfaVerified, true);
        assert.equal(active.principal, 'pilot-administrator');
        assert.equal(await auth.currentBySessionId(active.sessionId), true);
        assert.equal((await app.inject({ url: '/synthetic-step', headers: { cookie: credential } })).json().ok, true);
        identity.failCleanup = true;
        const interrupted = await post(app, 'admin/logout', {}, credential);
        assert.equal(interrupted.statusCode, 503);
        assert.deepEqual(interrupted.json(), { ok: false });
        assert.equal(await auth.currentBySessionId(active.sessionId), false);
        identity.failCleanup = false;
        assert.equal((await post(app, 'admin/logout', {}, credential)).statusCode, 200);
        assert.equal(identity.seen.size, 0);
      });

      await t.test('uncertain delivery, expiry, cross-role attempt limits and global logout', async () => {
        uncertain = true;
        const lost = await post(app, 'customer/request', login);
        assert.equal(lost.statusCode, 202);
        assert.equal((await post(app, 'customer/verify', { code: sent.at(-1)!.code }, getCookie(lost))).statusCode, 401);
        uncertain = false;
        await inspect.query("UPDATE pilot_auth.challenges SET issued_at=now()-interval '61 seconds'");
        const expired = await request('customer');
        await inspect.query("UPDATE pilot_auth.challenges SET expires_at=now()-interval '1 second'");
        assert.equal((await post(app, 'customer/verify', { code: expired.code }, expired.cookie)).statusCode, 401);
        await inspect.query("UPDATE pilot_auth.challenges SET issued_at=now()-interval '61 seconds'");
        customer = await verify('customer', await request('customer'));
        security = await verify('security', await request('security'));
        const all = [customer, security].join('; ');
        assert.equal((await post(app, 'logout', {}, all)).statusCode, 200);
        assert.equal((await state(app, all)).authenticated, false);
        const pending = await request('customer');
        const other = await request('security');
        const wrong = pending.code === '000000' ? '999999' : '000000';
        for (let i = 0; i < 5; ++i)
          assert.equal((await post(app, 'customer/verify', { code: wrong }, pending.cookie)).statusCode, 401);
        assert.equal((await post(app, 'security/verify', { code: other.code }, other.cookie)).statusCode, 401);
      });
    } finally { await app.close(); }
  });
});

test('ten isolated browser sessions, one S01 employee OTP, two MFA portals and retryable global logout', async () => {
  const seed = randomBytes(32);
  const password = randomBytes(24).toString('base64url');
  const passwordVerifier = await createAdminPasswordVerifier(password);
  let clock = Date.now();
  const totp = () => authenticator(seed, clock);

  await withPilotDatabase(async (pool, inspect) => withDatabase('identity-and-tenancy', async identityPool => {
    const app = Fastify();
    const identity = await setupIdentity({ ...identityOptions({ totpSecret: seed, passwordVerifier }), clock: () => clock },
      { pool: identityPool, key: randomBytes(32) });
    const sent: CodeMessage[] = [];
    let interrupted = true;
    const auth = registerPilotAuth(app, {
      pool, email, secret, portals,
      identity: { ...identity, async revoke(portal, sessionId) {
        if (interrupted) {
          interrupted = false;
          throw new Error('Simulated unavailable writer');
        }
        await identity.revoke(portal, sessionId);
      } },
      async sendCode(message) { sent.push(message); },
    });
    app.post('/synthetic-admin', async request =>
      ({ ok: await auth.verifyStepUp(request, 'tenant', totp()) }));
    try {
      const registration = await post(app, 'customer/request', register);
      assert.equal(sent.length, 1);
      const { rows: [challenge] } = await inspect.query(`SELECT identity_challenge, verifier
        FROM pilot_auth.challenges WHERE portal='customer'`);
      assert.equal(challenge.verifier, null);
      const proof = { challengeId: challenge.identity_challenge, otp: sent[0].code };
      await assert.rejects(identity.verify('tenant', { ...proof, password, totp: totp() }), { code: 'UNAUTHENTICATED' });
      const employee = await post(app, 'customer/verify', { code: sent[0].code }, getCookie(registration));
      assert.equal(employee.statusCode, 200);
      await assert.rejects(identity.verify('customer', proof), { code: 'UNAUTHENTICATED' });
      const employeeSession = await state(app, getCookie(employee), 'customer');
      assert.equal(employeeSession.principal, 'pilot-employee');
      assert.equal(employeeSession.mfaVerified, false);
      assert.equal(await identity.current('customer', employeeSession.sessionId), true);
      assert.equal(await identity.current('tenant', employeeSession.sessionId), false);
      assert.equal(await identity.stepUp('customer', employeeSession.sessionId, totp()), false);
      const tenant = await post(app, 'tenant/request', login);
      assert.equal(sent.length, 2);
      const factors = { password, code: sent[1].code, totp: totp() };
      const response = await post(app, 'tenant/verify', factors, getCookie(tenant));
      assert.equal(response.statusCode, 200, response.body);
      const cookie = getCookie(response);
      const active = await state(app, cookie, 'tenant');
      assert.equal(active.mfaVerified, true);
      assert.equal(active.role, 'tenant-admin');
      assert.equal(await auth.currentBySessionId(active.sessionId, undefined, active), true);
      assert.equal(await identity.current('admin', active.sessionId), false);
      assert.equal(await identity.current('customer', active.sessionId), false);
      const step = async () =>
        (await app.inject({ url: '/synthetic-admin', method: 'POST', headers: { cookie } })).json().ok;
      assert.equal(await step(), false);
      clock += 30_000;
      assert.equal(await step(), true);
      assert.equal(await step(), false);
      const credentials = [cookie, getCookie(employee)];
      const sessions = [active, employeeSession];
      for (const [portal, role] of Object.entries(portals)) {
        if (portal === 'customer' || portal === 'tenant') continue;
        const requested = await post(app, portal + '/request', login);
        assert.equal(sent.length, credentials.length + 1);
        const message = sent.at(-1)!;
        assert.equal(message.portal, portal);
        assert.equal(message.to, email);
        const challengeCookie = getCookie(requested);
        const code = message.code;
        if (portal === 'admin') {
          clock += 30_000;
          assert.equal((await post(app, 'admin/verify', { code }, challengeCookie)).statusCode, 401);
        }
        const result = await post(app, portal + '/verify',
          portal === 'admin' ? { code, password, totp: totp() } : { code }, challengeCookie);
        assert.equal(result.statusCode, 200, portal);
        const signed = getCookie(result);
        const session = await state(app, signed, portal);
        assert.equal(session.role, role);
        assert.equal(session.mfaVerified, portal === 'admin');
        assert.equal((await state(app, signed, 'customer')).authenticated, false);
        assert.equal(await auth.currentBySessionId(session.sessionId, undefined, session), true);
        sessions.push(session);
        credentials.push(signed);
      }
      assert.equal(new Set(sessions.map(s => s.sessionId)).size, 10);
      assert.equal(sent.length, 10);
      const all = credentials.join('; ');
      for (const session of sessions)
        assert.equal((await state(app, all, session.portal)).sessionId, session.sessionId);
      assert.equal((await post(app, 'logout', {}, all)).statusCode, 503);
      for (const session of sessions) assert.equal(await auth.currentBySessionId(session.sessionId), false);
      assert.equal(await identity.current('customer', employeeSession.sessionId), true);
      assert.equal(await identity.current('tenant', active.sessionId), false);
      assert.equal((await post(app, 'logout', {}, all)).statusCode, 200);
      assert.equal(await identity.current('customer', employeeSession.sessionId), false);
      assert.equal(await identity.current('admin', sessions.find(s => s.portal === 'admin').sessionId), false);
    } finally { await app.close(); }
  }));
});

test('legacy account signs in across writer reconnects, without reviving old credentials or disabled access', async () => {
  await withPilotDatabase(async (pool, inspect, reopen) =>
    withDatabase('identity-and-tenancy', async (identityPool, restart) => {
      // Recreate the previous keyed registration, cookie and pending local OTP
      // exactly as that release wrote them. No code path may upgrade a bearer.
      const digest = (...values: string[]) => createHmac('sha256', secret)
        .update(JSON.stringify(['headrun-auth-v1', origin, 'headrun-pilot', ...values])).digest();
      const hash = (...values: string[]) => digest(...values).toString('hex');
      const subject = hash('tester', email);
      const binding = hash('assignment', subject, 'customer', 'employee');
      const legacy = randomBytes(32).toString('base64url');
      const legacyBrowser = randomBytes(32).toString('base64url');
      const sessionId = randomUUID();
      const delivery = randomUUID();
      const registered = await inspect.query(`INSERT INTO pilot_auth.accounts (tenant,campus,subject,revision)
        VALUES ('headrun','headrun-pilot',$1,7) RETURNING *`, [subject]);
      await inspect.query(`INSERT INTO pilot_auth.sessions
        (tenant,campus,subject,portal,role_name,binding,revision,session_id,principal,credential_hash,mfa_verified)
        VALUES ('headrun','headrun-pilot',$1,'customer','employee',$2,7,$3,$1,$4,false)`,
      [subject, binding, sessionId, hash('session', 'customer', legacy)]);
      await inspect.query(`INSERT INTO pilot_auth.challenges
        (tenant,campus,subject,portal,role_name,binding,revision,intent,delivery_id,browser_hash,verifier,delivered,issued_at)
        VALUES ('headrun','headrun-pilot',$1,'customer','employee',$2,7,'login',$3,$4,$5,true,now()-interval '2 minutes')`,
      [subject, binding, delivery, hash('browser', 'customer', legacyBrowser), digest('otp', 'customer', delivery, '071213')]);

      const sent: CodeMessage[] = [];
      const key = randomBytes(32);
      let disableDuringProof = false;
      let interruptedSession: string | undefined;
      const start = async () => {
        const identity = await setupIdentity(identityOptions(), { pool: identityPool, key });
        const app = Fastify();
        const auth = registerPilotAuth(app, {
          pool, email, secret, portals: { customer: 'employee' }, async sendCode(message) { sent.push(message); },
          identity: { ...identity, async verify(portal, proof) {
            const verified = await identity.verify(portal, proof);
            if (disableDuringProof) {
              interruptedSession = verified.sessionId;
              await inspect.query('UPDATE pilot_auth.accounts SET disabled=true');
            }
            return verified;
          } },
        });
        app.get('/customer-action', async request => ({ ok: !!await auth.current(request, 'customer') }));
        return { app, auth, identity };
      };
      let host = await start();
      const reconnect = async () => {
        await host.app.close();
        pool = await reopen();
        identityPool = await restart();
        host = await start();
      };
      try {
        assert.equal((await state(host.app, '__Host-rmz-session-customer=' + legacy)).authenticated, false);
        assert.equal(await host.auth.currentBySessionId(sessionId), false);
        assert.equal((await post(host.app, 'customer/verify', { code: '071213' },
          '__Host-rmz-challenge-customer=' + legacyBrowser)).statusCode, 401);
        for (const body of [register, { ...login, companyCode: 'HEADRUN' }]) {
          assert.equal((await post(host.app, 'customer/request', body)).statusCode, 202);
        }
        assert.equal(sent.length, 0);
        const request = await post(host.app, 'customer/request', login);
        assert.equal(sent.length, 1);
        await reconnect();
        const reply = await post(host.app, 'customer/verify', { code: sent[0].code }, getCookie(request));
        assert.equal(reply.statusCode, 200);
        const cookie = getCookie(reply);
        await reconnect();
        const active = await state(host.app, cookie, 'customer');
        assert.equal(active.principal, 'pilot-employee');
        assert.equal(await host.identity.current('customer', active.sessionId), true);
        assert.equal(await host.auth.currentBySessionId(active.sessionId, undefined, active), true);
        assert.deepEqual((await inspect.query('SELECT * FROM pilot_auth.accounts')).rows, registered.rows);
        const action = async () => (await host.app.inject({ url: '/customer-action', headers: { cookie } })).json().ok;
        assert.equal(await action(), true);
        await host.identity.revoke('customer', active.sessionId);
        assert.equal(await action(), false);
        assert.equal((await state(host.app, cookie, 'customer')).authenticated, false);

        const pending = await post(host.app, 'customer/request', login);
        assert.equal(sent.length, 2);
        disableDuringProof = true;
        const denied = await post(host.app, 'customer/verify', { code: sent[1].code }, getCookie(pending));
        assert.equal(denied.statusCode, 401);
        assert.equal(denied.headers['set-cookie'], undefined);
        assert.ok(interruptedSession);
        assert.equal(await host.identity.current('customer', interruptedSession), false);
        assert.equal(await host.auth.currentBySessionId(active.sessionId), false);
        await inspect.query("UPDATE pilot_auth.challenges SET issued_at=now()-interval '61 seconds'");
        for (const body of [login, register]) {
          assert.equal((await post(host.app, 'customer/request', body)).statusCode, 202);
        }
        assert.equal(sent.length, 2);
        await inspect.query('UPDATE pilot_auth.accounts SET disabled=false');
        assert.equal((await post(host.app, 'customer/verify', { code: sent[1].code }, getCookie(pending))).statusCode, 401);
        assert.equal(await host.auth.currentBySessionId(active.sessionId), false);
        disableDuringProof = false;
        const fresh = await post(host.app, 'customer/request', login);
        assert.equal(sent.length, 3);
        const renewed = await post(host.app, 'customer/verify', { code: sent[2].code }, getCookie(fresh));
        assert.equal(renewed.statusCode, 200);
        assert.equal((await state(host.app, getCookie(renewed))).principal, 'pilot-employee');
        assert.deepEqual((await inspect.query('SELECT * FROM pilot_auth.accounts')).rows,
          [{ ...registered.rows[0], revision: 9 }]);
      } finally { await host.app.close(); }
    }));
});

test('one verified duty per operational login survives competing hosts, reconnect and handover', async () => {
  await withPilotDatabase(async (pool, inspect, reopen) => {
    const sent: CodeMessage[] = [];
    const identity = factorFixture();
    function host(address = email) {
      const app = Fastify();
      const auth = registerPilotAuth(app, {
        pool, email: address, secret, portals, identity, async sendCode(message) { sent.push(message); },
      });
      return { app, auth };
    }
    let first = host();
    const second = host();
    const other = host('another@example.invalid');
    async function signIn(portal: string) {
      const before = sent.length;
      const challenge = await post(first.app, portal + '/request', portal === 'customer' ? register : login);
      assert.equal(sent.length, before + 1);
      const message = sent.at(-1)!;
      assert.equal(message.portal, portal);
      const verified = await post(first.app, portal + '/verify', { code: message.code }, getCookie(challenge));
      assert.equal(verified.statusCode, 200);
      const cookie = getCookie(verified);
      const session: PilotSession = await state(first.app, cookie, portal);
      assert.equal(session.portal, portal);
      return { cookie, session };
    }
    try {
      const customer = await signIn('customer');
      const desk = await signIn('front-office');
      const parking = await signIn('parking-valet');
      const runner = await signIn('delivery-runner');
      const reception = 'pilot-reception-desk-a';
      const relief = 'pilot-reception-b-desk-a';
      const lobby = 'pilot-lobby-manager-tower-a';
      const valet = 'pilot-valet-b-parking-a';
      const outgoing = 'pilot-runner-outlet-a';
      const incoming = 'pilot-runner-b-outlet-a';
      const bind = first.auth.bindDuty;
      assert.equal(await bind(customer.session, reception), false);
      assert.equal(await bind(desk.session, valet), false);
      assert.equal(await bind(desk.session, 'unassigned'), false);
      assert.equal(await bind(desk.session, lobby, AbortSignal.abort()), false);
      assert.equal(await other.auth.bindDuty(desk.session, lobby), false);
      for (const override of [{ portal: 'parking-valet' }, { sessionId: randomUUID() },
        { mfaVerified: true }, { expiresAtMs: desk.session.expiresAtMs + 1 }]) {
        const forged = { ...desk.session, ...override };
        assert.equal(await bind(forged, override.portal ? valet : lobby), false);
      }

      // Simultaneous, valid assignments on two hosts can select only one.
      const race = await Promise.all([bind(desk.session, reception), second.auth.bindDuty(desk.session, relief)]);
      assert.deepEqual([...race].sort(), [false, true]);
      const [winner, denied] = race[0] ? [reception, relief] : [relief, reception];
      assert.equal(await second.auth.bindDuty(desk.session, winner), true);
      assert.equal(await bind(desk.session, denied), false);
      assert.equal(await bind(desk.session, lobby), false);
      assert.equal(await bind(parking.session, valet), true);
      assert.equal(await bind(parking.session, 'pilot-valet-parking-a'), false);
      assert.equal(await bind(parking.session, 'pilot-parking-parking-a'), false);
      assert.equal(await bind(runner.session, outgoing), true);
      assert.equal(await bind(runner.session, incoming), false);
      const { rows: [row] } = await inspect.query('SELECT principal FROM pilot_auth.sessions WHERE session_id=$1',
        [desk.session.sessionId]);
      assert.match(row.principal, /^[a-f0-9]{64}$/);
      assert.notEqual(row.principal, desk.session.principal);

      await Promise.all([first.app.close(), second.app.close(), other.app.close()]);
      pool = await reopen();
      first = host();
      const resumed = first.auth;
      assert.deepEqual(await state(first.app, desk.cookie, 'front-office'), desk.session);
      assert.equal(await resumed.currentBySessionId(desk.session.sessionId, undefined, desk.session), true);
      assert.equal(await resumed.bindDuty(desk.session, winner), true);
      assert.equal(await resumed.bindDuty(desk.session, denied), false);
      assert.equal(await resumed.bindDuty(runner.session, incoming), false);
      assert.equal(await resumed.bindDuty(parking.session, valet), true);
      assert.equal((await post(first.app, 'delivery-runner/logout', {}, runner.cookie)).statusCode, 200);
      assert.equal(await resumed.bindDuty(runner.session, outgoing), false);
      const next = await signIn('delivery-runner');
      assert.notEqual(next.session.sessionId, runner.session.sessionId);
      assert.equal(await resumed.bindDuty(next.session, incoming), true);
      assert.equal(await resumed.bindDuty(next.session, outgoing), false);
      assert.equal(await resumed.bindDuty(runner.session, incoming), false);

      // A pre-upgrade principal cannot acquire a new operator assignment.
      await inspect.query("UPDATE pilot_auth.sessions SET principal=subject WHERE portal='front-office'");
      assert.equal(await resumed.currentBySessionId(desk.session.sessionId), false);
      assert.equal((await state(first.app, desk.cookie, 'front-office')).authenticated, false);
      assert.equal(await resumed.bindDuty(desk.session, lobby), false);
      const renewed = await signIn('front-office');
      assert.equal(await resumed.bindDuty(renewed.session, lobby), true);
      assert.equal(await resumed.bindDuty(renewed.session, winner), false);
      await inspect.query("UPDATE pilot_auth.sessions SET idle_until=now()-interval '1 second' WHERE portal='parking-valet'");
      assert.equal(await resumed.bindDuty(parking.session, valet), false);
      await inspect.query('UPDATE pilot_auth.accounts SET disabled=true');
      assert.equal(await resumed.bindDuty(next.session, incoming), false);
      await inspect.query('UPDATE pilot_auth.accounts SET disabled=false');
      assert.equal(await resumed.bindDuty(next.session, incoming), false);
    } finally { await Promise.all([first.app.close(), second.app.close(), other.app.close()]); }
  });
});

test('tenant MFA issues one code to an existing employee, with no contact information or OTP on exchange', async () => {
  const key = randomBytes(32);
  const seed = randomBytes(32);
  const password = randomBytes(24).toString('base64url');
  const passwordVerifier = await createAdminPasswordVerifier(password);
  let clock = Date.now();
  const options = { ...identityOptions({ totpSecret: seed, passwordVerifier }), clock: () => clock };
  const sent: CodeMessage[] = [];
  await withPilotDatabase(async (pool, inspect, reopen) =>
    withDatabase('identity-and-tenancy', async (identityPool, restart) => {
      let failAfterVerify = false;
      let calls = 0;
      const host = async () => {
        const identity = await setupIdentity(options, { pool: identityPool, key });
        const app = Fastify();
        const auth = registerPilotAuth(app, {
          pool, secret, email, portals, async sendCode(message) { sent.push(message); },
          identity: { ...identity, async verifyEmployerCode(...args) {
            calls++;
            const result = await identity.verifyEmployerCode(...args);
            if (failAfterVerify) throw Object.assign(new Error('Lost reply'), { code: 'UNKNOWN_OUTCOME' });
            return result;
          } },
        });
        return { app, identity, auth };
      };
      let browser = await host();
      const redeem = (code: string) => post(browser.app, 'customer/employer-code', { code });
      const issuer = 'tenant/employer-code';
      const token = () => randomBytes(32).toString('base64url');
      try {
        assert.equal((await redeem(token())).statusCode, 401);
        const input = { operationId: randomUUID(), totp: authenticator(seed, clock) };
        assert.equal((await post(browser.app, issuer, input)).statusCode, 401);
        assert.equal((await inspect.query('SELECT 1 FROM pilot_auth.accounts')).rowCount, 0);
        assert.equal(calls, 0);
        const invitation = await post(browser.app, 'customer/request', register);
        const employee = await post(browser.app, 'customer/verify', { code: sent[0].code }, getCookie(invitation));
        const prior = await state(browser.app, getCookie(employee), 'customer');
        const loginRequest = await post(browser.app, 'tenant/request', login);
        const tenant = await post(browser.app, 'tenant/verify',
          { code: sent[1].code, password, totp: input.totp }, getCookie(loginRequest));
        const cookie = getCookie(tenant);
        const active = await state(browser.app, cookie, 'tenant');
        const headers = { 'x-rmz-session-id': active.sessionId, 'x-csrf-token': pilotCsrf(secret, active) };
        assert.equal((await post(browser.app, issuer, { ...input, uid: 'other' }, cookie, headers)).statusCode, 400);
        assert.equal((await post(browser.app, issuer, input, cookie, { ...headers, origin: 'null' })).statusCode, 403);
        assert.equal((await post(browser.app, issuer, input, getCookie(employee), headers)).statusCode, 401);
        assert.equal((await post(browser.app, issuer, input, cookie,
          { ...headers, 'x-rmz-session-id': randomUUID() })).statusCode, 401);
        assert.equal((await post(browser.app, issuer, input, cookie,
          { ...headers, 'x-csrf-token': pilotCsrf(secret, prior) })).statusCode, 403);
        // The step that opened the MFA session cannot issue a credential.
        assert.equal((await post(browser.app, issuer, input, cookie, headers)).statusCode, 403);
        const issueCode = (operationId: string = randomUUID()) => {
          clock += 30_000;
          return post(browser.app, issuer, { operationId, totp: authenticator(seed, clock) }, cookie, headers);
        };
        const issued = await issueCode(input.operationId);
        assert.equal(issued.statusCode, 200);
        assert.match(issued.headers['cache-control'] as string, /no-store/);
        assert.deepEqual(Object.keys(issued.json()).sort(), ['code', 'expiresAt', 'version']);
        const { code, expiresAt } = issued.json();
        assert.match(code, /^[A-Za-z0-9_-]{43}$/);
        assert.equal(Date.parse(expiresAt), clock + 600_000);
        assert.equal((await issueCode(input.operationId)).statusCode, 429);
        for (const table of ['accounts', 'limits', 'challenges', 'sessions']) {
          const data = await inspect.query('SELECT * FROM pilot_auth.' + table);
          assert.ok(!JSON.stringify(data.rows).includes(code));
        }
        assert.equal((await post(browser.app, 'customer/employer-code', { code, email })).statusCode, 401);
        assert.equal((await post(browser.app, 'customer/employer-code', { code }, '',
          { 'sec-fetch-site': 'cross-site' })).statusCode, 403);
        assert.equal((await post(browser.app, 'customer/employer-code?code=x', { code })).statusCode, 400);
        assert.equal((await post(browser.app, 'admin/employer-code', { code })).statusCode, 404);
        assert.equal((await redeem('HEADRUN')).statusCode, 401);
        assert.equal((await redeem(token())).statusCode, 401);
        assert.equal(calls, 0);
        await browser.app.close();
        pool = await reopen();
        identityPool = await restart();
        browser = await host();
        const outcomes = await Promise.all([redeem(code), redeem(code)]);
        assert.deepEqual(outcomes.map(r => r.statusCode).sort(), [200, 401]);
        assert.equal(calls, 1);
        const result = outcomes.find(r => r.statusCode === 200)!;
        assert.deepEqual(result.json(), { ok: true });
        assert.ok(!JSON.stringify(result.headers).includes(code));
        const customer = await state(browser.app, getCookie(result), 'customer');
        assert.equal(customer.principal, 'pilot-employee');
        assert.equal(customer.mfaVerified, false);
        assert.equal(await browser.identity.current('customer', customer.sessionId), true);
        assert.equal(await browser.identity.current('customer', prior.sessionId), false);
        assert.equal(await browser.auth.currentBySessionId(prior.sessionId), false);
        assert.equal((await state(browser.app, getCookie(result), 'tenant')).authenticated, false);
        assert.equal((await state(browser.app, cookie, 'tenant')).sessionId, active.sessionId);
        assert.equal((await post(browser.app, 'customer/logout', {}, getCookie(result))).statusCode, 200);
        assert.equal(await browser.identity.current('customer', customer.sessionId), false);
        const rotated = await issueCode();
        const replacement = await issueCode();
        assert.equal(rotated.statusCode, 200);
        assert.equal(replacement.statusCode, 200);
        assert.equal((await redeem(rotated.json().code)).statusCode, 401);
        assert.equal(calls, 1);
        failAfterVerify = true;
        assert.equal((await redeem(replacement.json().code)).statusCode, 503);
        failAfterVerify = false;
        assert.equal((await redeem(replacement.json().code)).statusCode, 401);
        assert.equal(calls, 2);
        const expired = await issueCode();
        assert.equal(expired.statusCode, 200);
        await inspect.query("UPDATE pilot_auth.limits SET expires_at=now()-interval '1 second' WHERE starts_with(bucket,'employer:')");
        assert.equal((await redeem(expired.json().code)).statusCode, 401);
        const last = await issueCode();
        assert.equal(last.statusCode, 200);
        assert.equal((await issueCode()).statusCode, 429);
        await inspect.query('UPDATE pilot_auth.accounts SET disabled=true');
        await inspect.query('UPDATE pilot_auth.accounts SET disabled=false');
        assert.equal((await redeem(last.json().code)).statusCode, 401);
        assert.equal(calls, 2);
        assert.equal(sent.length, 2);
      } finally { await browser.app.close(); }
    }));
});

test('independent Headrun members use real S01 review, scoped sessions, staff authority and targeted codes', async () => {
  const seed = randomBytes(32);
  const password = randomBytes(32).toString('base64url');
  const admin = { totpSecret: seed, passwordVerifier: await createAdminPasswordVerifier(password) };
  const key = randomBytes(32);
  const applicant = 'synthetic-applicant@headrun.com';
  const employee = 'synthetic-colleague@headrun.com';
  let clock = Date.now();
  const nomineePassword = randomBytes(32).toString('base64url');
  const registration = { registrationRef: randomUUID(), firstAdminRef: randomUUID() };
  const nominee = { ...registration, uid: randomUUID(), grantId: randomUUID(), workEmail: 'synthetic-nominee@headrun.com',
    totpSecret: randomBytes(32), passwordVerifier: await createAdminPasswordVerifier(nomineePassword) };
  const options = { ...identityOptions(admin, 'headrun.com', nominee), clock: () => clock };
  await withPilotDatabase(async (pool, inspect, reopen) =>
    withDatabase(domain.name, async (writer, restart) => {
      const sent: CodeMessage[] = [];
      const start = async () => {
        const identity = await setupIdentity(options, { pool: writer, key });
        const app = Fastify();
        const settings = {
          pool, email, secret, portals, identity, memberDomain: 'headrun.com' as const, staffEnabled: true as const,
          firstAdministratorEmail: nominee.workEmail,
          async sendCode(message: CodeMessage) { sent.push(message); },
        };
        const auth = registerPilotAuth(app, settings);
        let active: PilotSession | null;
        app.get<{ Params: { portal: string } }>('/internal/:portal', async request => {
          active = await auth.current(request, request.params.portal, false);
          return { ok: !!active };
        });
        return { app, auth, settings, identity, async read(cookie: string, portal = 'customer') {
          await app.inject({ url: '/internal/' + portal, headers: { cookie } });
          assert(active);
          return active;
        } };
      };
      let host = await start();
      const cold = async () => {
        await host.app.close();
        pool = await reopen();
        writer = await restart();
        host = await start();
      };
      const request = async (address: string, portal = 'customer', intent = 'login', previous = '') => {
        const response = await post(host.app, portal + '/request', { email: address, intent }, previous);
        assert.equal(response.statusCode, 202, response.body);
        assert.deepEqual(response.json(), { ok: true });
        const cookie = getCookie(response);
        if (portal === 'customer') assert.match(cookie, /^__Host-rmz-challenge-customer=[\w-]{123}$/);
        return cookie;
      };
      const challenge = async (address: string, portal = 'customer', intent = 'login') => {
        const before = sent.length;
        const cookie = await request(address, portal, intent);
        assert.equal(sent.length, before + 1);
        const message = sent[before];
        assert.equal(message.to, address.trim().toLowerCase());
        assert.equal(message.portal, portal);
        return { cookie, code: message.code, portal };
      };
      const verify = (input: Awaited<ReturnType<typeof challenge>>, extra = {}, other = '') =>
        post(host.app, input.portal + '/verify', { code: input.code, ...extra },
          [input.cookie, other].filter(Boolean).join('; '));
      const loginAs = async (address: string, portal: string, intent: string, extra = {}) => {
        const reply = await verify(await challenge(address, portal, intent), extra);
        assert.equal(reply.statusCode, 200, reply.body);
        return getCookie(reply);
      };
      const tamper = (cookie: string) => cookie.replace(/=./, pair => pair === '=a' ? '=b' : '=a');
      const second = async (cookie: string, portal = 'customer') => (await state(host.app, cookie, portal)).authenticated;

      try {
        for (const overrides of [{ memberDomain: 'other.invalid' }, { memberDomain: undefined },
          { identity: factorFixture() }, { firstAdministratorEmail: email }]) {
          assert.throws(() => registerPilotAuth(Fastify(), { ...host.settings, ...overrides } as typeof host.settings));
        }
        const disabled = Fastify();
        registerPilotAuth(disabled, { ...host.settings, staffEnabled: undefined, memberDomain: undefined,
          firstAdministratorEmail: undefined });
        try {
          assert.equal((await post(disabled, 'customer/request', { email: applicant, intent: 'register' })).statusCode, 202);
        } finally { await disabled.close(); }
        await Promise.all(['bad@other.invalid', 'bad@sub.headrun.com', 'x@headrun.com.invalid',
          'x@headrun.com\r\n', 'K@headrun.com', 'a..b@headrun.com'].map(address => request(address)));
        await Promise.all(['security', 'tenant', 'admin', 'visitor'].map(portal => request(applicant, portal)));
        assert.equal(sent.length, 0);
        const pending = await challenge(' ' + applicant.toUpperCase() + ' ', 'customer', 'register');
        const other = await request(applicant);
        assert.notEqual(pending.cookie, other);
        await cold();
        for (const cookie of [other, tamper(pending.cookie), pending.cookie + '; ' + pending.cookie]) {
          assert.equal((await verify({ ...pending, cookie })).statusCode, 401);
        }
        const response = await verify(pending);
        assert.equal(response.statusCode, 200, response.body);
        const review = response.json();
        assert.deepEqual(Object.keys(review).sort(), ['caseId', 'state']);
        assert.equal(review.state, 'REVIEW');
        assert(!response.cookies.some(item => item.value));
        assert.equal((await verify(pending)).statusCode, 401);
        assert.equal((await inspect.query('SELECT * FROM pilot_auth.accounts')).rowCount, 0);
        assert.equal((await inspect.query('SELECT * FROM pilot_auth.sessions')).rowCount, 0);

        const tester = await loginAs(email, 'customer', 'register');
        const tenant = await loginAs(email, 'tenant', 'login', { password, totp: authenticator(seed, clock) });
        clock += 30_000;
        const site = await loginAs(email, 'admin', 'login', { password, totp: authenticator(seed, clock) });
        const reviewer = await host.read(site, 'admin');
        const issuer = await host.read(tenant, 'tenant');
        const run = async <K extends keyof typeof domain.operations>(actor: PilotSession, operation: K, input: Input<K>) => {
          const service = createPostgresService(options, {
            pool: writer, key, verify: (who, permission) => who.permissions.includes(permission)
              && host.auth.currentBySessionId(who.sessionId, undefined, actor),
          });
          return service.dispatch({
            domain: domain.name, tenant: 'headrun', campus: 'headrun-pilot', operation, input,
            authority: { ...adminBinding(actor.portal, actor.sessionId), permissions: [domain.operations[operation].permission] },
            operationId: randomUUID(), correlationId: randomUUID(),
          }) as Promise<Output<K>>;
        };
        const before = sent.length;
        await request(nominee.workEmail, 'tenant');
        assert.equal(sent.length, before);
        await run(reviewer, 'registerTenant', registration);
        await inspect.query("UPDATE pilot_auth.challenges SET issued_at=now()-interval '61 seconds' WHERE NOT delivered");
        const login = await challenge(nominee.workEmail, 'tenant');
        assert.equal((await verify(login)).statusCode, 401);
        const nomineeFactors = { password: nomineePassword, totp: authenticator(nominee.totpSecret, clock) };
        assert.equal((await verify(login, { ...nomineeFactors, password })).statusCode, 401);
        const administrator = getCookie(await verify(login, nomineeFactors));
        assert.match(administrator, /^__Host-rmz-session-tenant=[\w-]{123}$/);
        await cold();
        const nominated = await host.read(administrator, 'tenant');
        assert.equal(nominated.principal, nominee.uid);
        assert.equal(nominated.role, 'tenant-admin');
        assert.equal(nominated.mfaVerified, true);
        assert.equal(nominated.evaluator, undefined);
        assert.deepEqual(nominated.portals, ['tenant']);
        assert.equal(await host.auth.currentBySessionId(nominated.sessionId, undefined, nominated), true);
        assert.equal(await host.auth.currentBySessionId(nominated.sessionId, undefined, issuer), false);
        assert.equal(await second(administrator.replace('tenant', 'admin'), 'admin'), false);
        assert.equal(await second(tenant, 'tenant'), true);
        const { cases: [item] } = await run(reviewer, 'listVerificationCases', {});
        assert.equal(item.caseId, review.caseId);
        await run(reviewer, 'decideVerification', { id: item.caseId, expectedVersion: item.version,
          evidenceRef: item.evidenceRef, decision: 'APPROVE' });
        assert.equal((await verify(pending)).statusCode, 401);
        const imported = async (source: Input<'importEmployees'>['source']) => {
          const batch = await run(issuer, 'importEmployees', { source, batchRef: randomUUID() });
          const id = batch.importId;
          await run(issuer, 'confirmEmployeeImport', { id, expectedVersion: batch.version });
          return (await run(issuer, 'getEmployeeImport', { id })).rows[0].employmentId!;
        };
        const employment = await imported({ kind: 'INDIVIDUAL', employee: {
          employeeNumber: 'WAVE-1', name: 'Synthetic Colleague', workEmail: employee,
        } });
        const contactless = await imported({ kind: 'CODES', count: 1 });
        const fresh = await challenge(applicant);
        const colleague = await challenge(employee);
        if (fresh.code !== colleague.code) assert.equal((await verify({ ...fresh, code: colleague.code })).statusCode, 401);
        const one = getCookie(await verify(fresh));
        const two = getCookie(await verify(colleague));
        await cold();
        const a = await host.read(one);
        const b = await host.read(two);
        assert.notEqual(a.principal, b.principal);
        assert.notEqual(a.sessionId, b.sessionId);
        for (const session of [a, b]) {
          assert.deepEqual(session.portals, ['customer']);
          assert.equal(session.evaluator, undefined);
          assert.equal(session.role, 'employee');
          assert.equal(session.mfaVerified, false);
          assert.equal(await host.auth.currentBySessionId(session.sessionId, undefined, session), true);
          assert.equal(await host.auth.currentBySessionId(session.sessionId), false);
          assert.equal(await host.auth.currentBySessionId(session.sessionId, undefined, JSON.parse(JSON.stringify(session))), false);
        }
        assert.equal(await host.auth.currentBySessionId(a.sessionId, undefined, { ...a, principal: b.principal }), false);
        assert.equal(await host.auth.currentBySessionId(a.sessionId, undefined, b), false);
        assert.equal(await second(tamper(one)), false);
        assert.equal(await second(one.replace('customer', 'admin'), 'admin'), false);
        assert.equal(await second(one + '; ' + site), false);
        assert.equal(await second(one + '; ' + site, 'admin'), false);
        assert.equal(await second(tester), true);
        const blocked = await challenge(applicant);
        assert.equal((await verify(blocked, {}, site)).statusCode, 409);
        assert.equal(await second(one), true);
        assert.equal(await second(site, 'admin'), true);

        const duty = (revision: number, revoked: boolean) => inspect.query(`INSERT INTO pilot_auth.staff_assignments
          (tenant,campus,slot_id,revision,portal,role_name,resource,employee_ref,employee_principal,
          starts_at,ends_at,revoked,operation_id,admin_session_id)
          VALUES ('headrun','headrun-pilot','pilot-valet-parking-a',$1,'parking-valet','valet','parking-a',
          $2,$3,now()-interval '1 minute',now()+interval '3 hours',$4,$5,$6)`,
        [revision, employment, b.principal, revoked, randomUUID(), reviewer.sessionId]);
        await duty(1, false);
        assert.deepEqual((await state(host.app, two)).portals, ['customer', 'parking-valet']);
        assert.deepEqual((await state(host.app, two, 'customer')).portals, ['customer', 'parking-valet']);
        assert.deepEqual((await state(host.app, one)).portals, ['customer']);
        assert.equal(await second(two, 'parking-valet'), false);
        const assignment = await challenge(employee, 'parking-valet');
        assert.match(sent.at(-1)!.staffGrantId!, /^staff-[a-f0-9]{64}$/);
        const assignmentCookie = getCookie(await verify(assignment, {}, two));
        await cold();
        const staff = await host.read(assignmentCookie, 'parking-valet');
        assert.equal(staff.role, 'valet');
        assert.equal(staff.principal, b.principal);
        assert.equal(staff.staff?.revision, 1);
        assert.equal(await host.auth.bindDuty(staff, sent.at(-1)!.staffGrantId!), true);
        assert.equal(await host.auth.bindDuty(staff, 'pilot-valet-parking-a'), false);
        await duty(2, true);
        assert.deepEqual((await state(host.app, two)).portals, ['customer']);
        assert.equal(await host.auth.currentBySessionId(staff.sessionId, undefined, staff), false);
        assert.equal(await second(assignmentCookie, 'parking-valet'), false);
        assert.equal(await second(two), true);
        await duty(3, false);
        assert.equal(await second(assignmentCookie, 'parking-valet'), false);

        const issue = async (employmentId: string | undefined, first = false) => {
          clock += 30_000;
          const actor = first ? nominated : issuer;
          const reply = await post(host.app, 'tenant/employer-code', {
            operationId: randomUUID(), totp: authenticator(first ? nominee.totpSecret : seed, clock), employmentId,
          }, first ? administrator : tenant, { 'x-rmz-session-id': actor.sessionId, 'x-csrf-token': pilotCsrf(secret, actor) });
          assert.equal(reply.statusCode, employmentId ? 200 : 429, reply.body);
          return reply.json().code as string;
        };
        await issue(undefined, true);
        const code = await issue(contactless, true);
        const replacement = await issue(employment);
        await cold();
        const redeem = (value: string) => post(host.app, 'customer/employer-code', { code: value });
        const concurrent = await Promise.all([redeem(code), redeem(code)]);
        assert.deepEqual(concurrent.map(reply => reply.statusCode).sort(), [200, 401]);
        const third = getCookie(concurrent.find(reply => reply.statusCode === 200)!);
        const thirdSession = await host.read(third);
        assert.notEqual(thirdSession.principal, a.principal);
        assert.notEqual(thirdSession.principal, b.principal);
        const replaced = getCookie(await redeem(replacement));
        assert.equal((await host.read(replaced)).principal, b.principal);
        assert.equal(await second(two), false);
        assert.equal(await second(one), true);
        assert.equal(await second(third), true);
        assert.equal((await inspect.query('SELECT * FROM pilot_auth.accounts')).rowCount, 5);
        assert.equal((await pool.query('SELECT * FROM pilot_auth.sessions')).rowCount, 0);
        for (const table of ['accounts', 'limits', 'challenges', 'sessions']) {
          const data = JSON.stringify((await inspect.query('SELECT * FROM pilot_auth.' + table)).rows);
          for (const value of [applicant, employee, nominee.workEmail, code, replacement, one.split('=')[1], two.split('=')[1]]) {
            assert(!data.includes(value));
          }
        }
        await inspect.query(`UPDATE pilot_auth.accounts SET disabled=true
          WHERE subject=(SELECT subject FROM pilot_auth.sessions WHERE session_id=$1)`, [a.sessionId]);
        assert.equal(await second(one), false);
        assert.equal(await second(replaced), true);
        assert.equal(await host.auth.currentBySessionId(a.sessionId, undefined, a), false);
        assert.equal((await post(host.app, 'customer/logout', {}, replaced)).statusCode, 200);
        assert.equal(await second(replaced), false);
        assert.equal(await second(third), true);
        assert.equal(await second(tester), true);
        assert.equal((await post(host.app, 'tenant/logout', {}, administrator)).statusCode, 200);
        assert.equal(await second(administrator, 'tenant'), false);
        assert.equal(await second(tenant, 'tenant'), true);
      } finally { await host.app.close(); }
    }));
});
