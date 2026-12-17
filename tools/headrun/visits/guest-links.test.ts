import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { type Authority } from '@rmz/contracts';
import Fastify from 'fastify';
import { createApiClient } from '../../../packages/api-clients/src/index.ts';
import { createAdminPasswordVerifier } from '../../../services/identity-and-tenancy/src/index.ts';
import { withPilotDatabase } from '../auth/fixture.ts';
import { pilotCsrf, registerPilotAuth } from '../auth/index.ts';
import { createPilotStore } from '../auth/store.ts';
import { parseContext } from '../client/context.ts';
import { withPilotCluster } from '../database/fixture.ts';
import { iso, site } from '../options/operations/site.ts';
import { createCampusRuntime, type CampusSession } from '../runtime/index.ts';
import { guestHost, parseGuestRequest, parseGuestResult } from './guest-client.ts';
import { guestStore } from './guest-store.ts';
import { registerGuestLinks } from './links.ts';

const origin = 'https://rmz.headrun.ai';
const secret = randomBytes(32).toString('hex');
const command = () => ({ idempotencyKey: randomUUID() });

test('Guest proof survives a restart, is never a session, and exchanges exactly once under concurrent redemption', async () => {
  await withPilotDatabase(async (pool, inspect, reopen) => {
    const issued = {
      ...site, hostId: randomUUID(), visitId: randomUUID(), memberId: randomUUID(), guestId: 'guest-017',
      grantId: randomUUID(), grantVersion: 1, memberVersion: 1, entitlementId: randomUUID(),
      meetingPlaceId: 'lobby-a' as const, start: Date.now() - 1000, end: Date.now() + 600_000,
    };
    const writer = guestStore({ pool, secret }, origin);
    const first = await writer.issue(issued);
    const second = await writer.issue(issued);
    assert.ok(first && second);
    const link = (url: string) => new URL(url).hash.slice(1);
    const proof = link(second.url);
    assert.equal(await writer.current(proof, false), null);
    assert.equal(await writer.redeem(link(first.url), async () => assert.fail()), undefined);
    assert.equal(await writer.redeem(proof, async () => false), undefined);
    assert.equal(await writer.redeem('A'.repeat(123), async () => assert.fail()), undefined);
    const future = await writer.issue({ ...issued, memberId: randomUUID(), start: Date.now() + 60_000 });
    assert.ok(future);
    assert.equal(await writer.redeem(link(future.url), async () => assert.fail()), undefined);
    assert.equal(await writer.issue({ ...issued, memberId: randomUUID(), end: Date.now() - 10 }), undefined);
    assert.equal((await pool.query('SELECT * FROM pilot_auth.guest_links')).rowCount, 0);
    const restart = await reopen();
    const store = guestStore({ pool: restart, secret }, origin);
    assert.equal(await guestStore({ pool: restart, secret }, 'http://localhost').redeem(proof, async () => assert.fail()), undefined);
    const results = await Promise.all(Array.from({ length: 4 }, () => store.redeem(proof, async candidate => {
      assert.deepEqual(candidate, issued);
      return true;
    })));
    const winners = results.filter(value => value !== undefined);
    assert.equal(winners.length, 1);
    const [credential] = winners;
    assert.equal(await store.redeem(credential, async () => assert.fail()), undefined);
    assert.equal(await store.redeem(proof, async () => assert.fail()), undefined);
    const active = await store.current(credential, true);
    assert.ok(active);
    assert.deepEqual(active.guestLink, issued);
    assert.ok(!JSON.stringify(active).includes(issued.hostId));
    assert.ok(await store.byId(active.sessionId, active));
    assert.ok(!await store.byId(active.sessionId, { ...active, guestLink: { ...issued, memberId: randomUUID() } }));
    assert.equal(await store.current(credential, true, randomUUID()), null);
    assert.equal(await store.logout(credential, randomUUID()), 'conflict');
    assert.ok(await store.byId(active.sessionId, active));
    const content = JSON.stringify((await inspect.query('SELECT * FROM pilot_auth.guest_links')).rows);
    assert.ok(!content.includes(proof) && !content.includes(credential));
    const replacement = await store.issue(issued);
    assert.ok(replacement);
    assert.equal(await store.current(credential, true), null);
    const renewed = await store.redeem(link(replacement.url), async () => true);
    assert.ok(renewed);
    const current = await store.current(renewed, true);
    assert.ok(current);
    assert.equal(await store.logout(renewed, current.sessionId), 'cleared');
    assert.equal(await store.current(renewed, false), null);
    assert.ok(!await store.byId(current.sessionId, current));
  });
});

test('An approved employee issues a private guest link, reception checks that exact pass and checkout retires entry', async t => {
  await withPilotCluster(async db => {
    const app = Fastify({ logger: false });
    const active = new Set<CampusSession>();
    let auth: ReturnType<typeof registerPilotAuth>;
    const password = randomBytes(32).toString('base64url');
    const admin = { passwordVerifier: await createAdminPasswordVerifier(password), totpSecret: randomBytes(32) };
    const runtime = await createCampusRuntime({
      pool: db.pool, admin, memberDomain: 'headrun.com',
      key: service => createHmac('sha256', secret).update(service).digest(),
      current: async (s, signal) => active.has(s) || auth.currentBySessionId(s.sessionId, signal, s),
      bindDuty: async (s, grantId) => active.has(s) && (s.portal === 'front-office' && grantId === 'pilot-reception-desk-a' ||
        s.portal === 'parking-valet' && grantId === 'pilot-parking-parking-a'),
    });
    function api(s: CampusSession, authority: Authority) {
      return createApiClient({
        authority, correlationId: randomUUID,
        async transport(input) {
          const headers = { ...input.headers, 'x-rmz-grant-id': authority.grantId, 'x-rmz-session-id': s.sessionId };
          const response = await runtime.request(s, { ...input, headers });
          return { status: response.status, headers: response.headers, body: response.body && JSON.parse(response.body) };
        },
      });
    }
    const open = (portal: 'admin' | 'front-office' | 'parking-valet', { sessionId, principal } = {
      sessionId: String(randomUUID()), principal: randomBytes(32).toString('hex'),
    }) => {
      const s: CampusSession = {
        ...site, portal, sessionId, principal,
        role: portal === 'admin' ? 'site-admin' : portal === 'front-office' ? 'reception' : 'parking',
        expiresAtMs: Date.now() + 600_000, mfaVerified: portal === 'admin', evaluator: true,
      };
      active.add(s);
      return s;
    };
    async function signInReviewer() {
      // S01 checks only the current 30-second counter after scrypt and the
      // database round trip. Hold that counter for this three-factor sign-in
      // only. Visit windows, session expiry and shift checks use real time.
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      try {
        const envelope: { challengeId: string; otp: string }[] = [];
        await runtime.identity.request('admin', async input => { envelope.push(input); });
        assert.equal(envelope.length, 1);
        const counter = Buffer.alloc(8);
        counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
        const mac = createHmac('sha256', admin.totpSecret).update(counter).digest();
        const totp = String((mac.readUInt32BE(mac[31] & 15) & 0x7fffffff) % 100_000_000).padStart(8, '0');
        const { challengeId, otp } = envelope[0];
        return await runtime.identity.verify('admin', { challengeId, otp, password, totp });
      } finally {
        t.mock.timers.reset();
      }
    }
    try {
      const reviewer = open('admin', await signInReviewer());
      const review = api(reviewer, (await runtime.authorities(reviewer))[0]);
      let code = '';
      const options = {
        origin, secret, pool: db.auth, identity: runtime.identity, memberDomain: 'headrun.com' as const,
        email: 'tester@example.invalid', portals: { customer: 'employee', visitor: 'visitor' },
        sendCode: async (message: { code: string }) => { code = message.code; },
      };
      const store = createPilotStore(options, origin);
      auth = registerPilotAuth(app, options);
      registerGuestLinks(app, {
        ...options, campus: runtime,
        async authorize(request) {
          const session = await auth.current(request, request.params.portal);
          const grant = request.headers['x-rmz-grant-id'];
          if (session && typeof grant === 'string' && request.headers['x-csrf-token'] === pilotCsrf(secret, session) &&
              request.headers['x-rmz-session-id'] === session.sessionId) return { session, grant };
        },
      });
      async function employee(name: string) {
        async function login() {
          const { browser, deliver } = await store.reserve('customer', name + '@headrun.com', 'register', undefined, '127.0.0.1');
          assert.ok(deliver);
          await deliver();
          return store.verify('customer', browser, { code }, '127.0.0.1', new Map());
        }
        const pending = await login();
        assert.ok(typeof pending === 'object' && pending?.state === 'REVIEW');
        const item = (await review.call('listVerificationCases', {})).cases.find(row => row.caseId === pending.caseId)!;
        await review.call('decideVerification', { id: item.caseId, decision: 'APPROVE',
          expectedVersion: item.version, evidenceRef: item.evidenceRef }, command());
        const credential = await login();
        assert.ok(typeof credential === 'string');
        const session = await store.current('customer', credential, true, undefined, new Map([['customer', credential]]));
        assert.ok(session);
        const authorities = await runtime.authorities(session);
        const host = guestHost({ ...session, authorities });
        assert.ok(host);
        const headers = { origin, cookie: '__Host-rmz-session-customer=' + credential, 'x-csrf-token': pilotCsrf(secret, session),
          'x-rmz-session-id': session.sessionId, 'x-rmz-grant-id': host.grantId };
        return { host, headers, api: api(session, host) };
      }
      const first = await employee('synthetic-host-a');
      const second = await employee('synthetic-host-b');
      const invitation = await first.api.call('createVisit', {
        invitationId: randomUUID(), startsAt: iso(Date.now() - 1500), endsAt: iso(Date.now() + 3_600_000),
        meetingPlaceId: 'cafe-a', guests: [
          { guestId: 'guest-010', channel: 'EMAIL' }, { guestId: 'guest-025', channel: 'EMAIL' },
          { guestId: 'guest-b', channel: 'EMAIL' }, { guestId: 'guest-111', channel: 'EMAIL' },
        ],
      }, command());
      const target = { id: invitation.id, memberId: invitation.members[0].memberId };
      const issue = (headers = first.headers, payload = target) =>
        app.inject({ method: 'POST', url: '/_pilot/customer/guest-link', headers, payload });
      const redeem = (proof: string, headers: Record<string, string> = {}) =>
        app.inject({ method: 'POST', url: '/_pilot/visitor/redeem', headers: { origin, ...headers }, payload: { proof } });
      assert.equal((await issue(second.headers)).statusCode, 403);
      assert.equal((await issue({ ...first.headers, 'x-csrf-token': 'invalid' })).statusCode, 401);
      assert.equal((await issue(first.headers, { ...target, memberId: invitation.members[2].memberId })).statusCode, 403);
      const result = await issue();
      assert.equal(result.statusCode, 200);
      const { url, expiresAt } = parseGuestResult(result.json(), origin);
      assert.equal(new URL(url).search, '');
      const proof = new URL(url).hash.slice(1);
      assert.equal((await app.inject('/invitation')).statusCode, 200);
      assert.equal((await app.inject('/invitation?proof=invalid')).statusCode, 400);
      assert.equal((await redeem(proof, { origin: 'https://other.invalid' })).statusCode, 403);
      assert.equal((await redeem(proof, { cookie: first.headers.cookie })).statusCode, 409);
      const redeemed = await redeem(proof);
      assert.equal(redeemed.statusCode, 200);
      assert.deepEqual(redeemed.json(), { ok: true });
      assert.equal((await redeem(proof)).statusCode, 403);
      const cookie = redeemed.cookies[0];
      assert.ok(cookie.httpOnly && cookie.secure && cookie.sameSite === 'Strict' && cookie.value.length === 123);
      assert.equal(cookie.name, '__Host-rmz-session-visitor');
      let headers = { cookie: cookie.name + '=' + cookie.value };
      const guestWriter = guestStore(options, origin);
      const original = await guestWriter.current(cookie.value, true);
      assert.ok(original);
      let guest = original;
      async function renew() {
        const replacement = await issue();
        assert.equal(replacement.statusCode, 200);
        const token = new URL(replacement.json().url).hash.slice(1);
        assert.equal((await redeem(token, { cookie: headers.cookie + '; ' + first.headers.cookie })).statusCode, 409);
        assert.equal((await redeem(token, { cookie: cookie.name + '=broken' })).statusCode, 409);
        const next = await redeem(token, headers);
        assert.equal(next.statusCode, 200);
        assert.ok(!await auth.currentBySessionId(guest.sessionId, undefined, guest));
        const fresh = await guestWriter.current(next.cookies[0].value, true);
        assert.ok(fresh);
        assert.notEqual(guest.sessionId, fresh.sessionId);
        headers = { cookie: cookie.name + '=' + next.cookies[0].value };
        guest = fresh;
      }
      const visible = await app.inject({ method: 'GET', url: '/_auth/visitor/session', headers });
      assert.ok(visible.json().authenticated && !visible.body.includes(first.host.principal));
      assert.ok(!(await app.inject({ method: 'GET', url: '/_auth/customer/session', headers })).json().authenticated);
      const snapshot = async () => parseContext('visitor', {
        portal: guest.portal, expiresAt: guest.expiresAt, sessionId: guest.sessionId, ...await runtime.context(guest),
      });
      const initial = await snapshot();
      assert.ok(!JSON.stringify(initial).includes('guestEpoch'));
      assert.equal(initial.visitor?.memberId, target.memberId);
      assert.equal(initial.visitor?.route?.toLocationId, 'cafe-a');
      assert.equal(initial.authorities[0].principal, 'guest-010');
      const customer = api(guest, initial.authorities[0]);
      assert.equal((await customer.call('getVisitorItinerary', target)).meetingPlaceId, 'cafe-a');
      await assert.rejects(customer.call('getVisitorItinerary', { ...target, memberId: invitation.members[1].memberId }),
        { code: 'FORBIDDEN' });
      const desk = open('front-office');
      const front = api(desk, (await runtime.authorities(desk))[0]);
      const generate = (actor: ReturnType<typeof api>) => actor.call('issueCampusCredential',
        { issuanceId: randomUUID(), medium: 'ROTATING_QR' }, command());
      const stale = await generate(customer);
      const previous = await generate(customer);
      const approved = await front.call('validateCampusPass',
        { readerId: 'desk-a', scanId: randomUUID(), presentationRef: previous.presentationRef }, command());
      await renew();
      await assert.rejects(front.call('validateCampusPass',
        { readerId: 'desk-a', scanId: randomUUID(), presentationRef: stale.presentationRef }, command()), { code: 'FORBIDDEN' });
      await assert.rejects(front.call('checkInVisitor',
        { ...target, validationId: approved.validationId, expectedVersion: initial.visitor!.version }, command()),
      { code: 'FORBIDDEN' });
      const visitor = api(guest, (await snapshot()).authorities[0]);
      const pass = await generate(visitor);
      const scan = await front.call('validateCampusPass',
        { readerId: 'desk-a', scanId: randomUUID(), presentationRef: pass.presentationRef }, command());
      const arrival = await front.call('checkInVisitor',
        { ...target, validationId: scan.validationId, expectedVersion: initial.visitor!.version }, command());
      const arrived = await snapshot();
      assert.equal(arrived.visitor?.state, 'ARRIVED');
      await db.inspect('pilot_auth').query(
        "UPDATE pilot_auth.guest_links SET idle_until=clock_timestamp() - interval '1 second' WHERE session_id=$1",
        [guest.sessionId]);
      assert.equal(await guestWriter.reader(target.id, target.memberId), undefined);
      assert.ok(!await auth.currentBySessionId(guest.sessionId, undefined, guest));
      await renew();
      const scoped = await snapshot();
      assert.equal(scoped.visitor?.memberId, target.memberId);
      assert.ok(scoped.visitor?.matchedItemId);
      const tower = api(guest, scoped.authorities[1]);
      const claim = await tower.call('createItemClaim',
        { itemId: scoped.visitor.matchedItemId, ownership: 'Synthetic ownership detail' }, command());
      const parking = open('parking-valet');
      const attendant = api(parking, (await runtime.authorities(parking))[0]);
      const reference = 'guest-m' + target.memberId.replaceAll('-', '');
      const vehicleId = 'vehicle-' + reference;
      const proofOfEntry = { method: 'FASTAG' as const, observationId: 'entry-' + reference };
      const otherRef = 'guest-m' + invitation.members[1].memberId.replaceAll('-', '');
      await assert.rejects(attendant.call('openParkingSession', {
        vehicleId: 'vehicle-' + otherRef, bayId: 'bay-a', mode: 'SELF',
        proof: { method: 'PLATE', observationId: 'entry-' + otherRef },
      }, command()), { code: 'FORBIDDEN' });
      assert.equal((await attendant.call('identifyParkingVehicle',
        { proof: proofOfEntry }, command())).vehicleId, vehicleId);
      const vehicle = await attendant.call('openParkingSession', {
        vehicleId, bayId: 'bay-a', mode: 'SELF', proof: proofOfEntry,
      }, command());
      const owner = api(guest, scoped.authorities[0]);
      assert.equal((await owner.call('listParkingSessions', {})).sessions[0].id, vehicle.id);
      const menu = await owner.call('getOutletMenu', { id: 'outlet-a' });
      const cart = await owner.call('quoteFoodCart',
        { id: menu.outletId, expectedVersion: menu.version, lines: [{ sku: 'coffee', quantity: 1 }] }, command());
      const order = await owner.call('placeFoodOrder',
        { cartId: cart.cartId, expectedVersion: cart.version, fulfilment: { mode: 'PICKUP' } }, command());
      const bill = await owner.call('createPaymentIntent', { sourceType: 'FOOD', sourceId: order.orderId }, command());
      await owner.call('startPaymentAttempt',
        { id: bill.obligationId, method: 'CARD', expectedVersion: bill.version }, command());
      assert.equal((await owner.call('getPaymentIntent', { id: bill.obligationId })).status, 'COMMITTED');
      assert.equal((await owner.call('getFoodOrder', { id: order.orderId })).status, 'READY');
      const proofOfExit = { method: 'PLATE' as const, observationId: 'exit-' + reference + '-' + vehicle.id };
      assert.equal((await attendant.call('identifyParkingVehicle',
        { proof: proofOfExit }, command())).activeSessionId, vehicle.id);
      const exit = await attendant.call('requestParkingExit',
        { id: vehicle.id, expectedVersion: vehicle.version, proof: proofOfExit }, command());
      assert.ok(exit.settlement.obligationId);
      await attendant.call('releaseParking',
        { id: vehicle.id, expectedVersion: exit.version, reason: 'PROVIDER_TIMEOUT' }, command());
      assert.equal((await owner.call('getParkingSession', { id: vehicle.id })).settlement.state, 'REQUESTED');
      await front.call('checkOutVisitor', { ...target, expectedVersion: arrival.version }, command());
      const remaining = await snapshot();
      assert.equal(remaining.visitor, undefined);
      assert.deepEqual(remaining.outstandingVisitor?.map(row => row.kind).sort(), ['CLAIM', 'ORDER', 'PARKING_PAYMENT']);
      assert.ok(remaining.outstandingVisitor?.some(row => row.kind === 'CLAIM' && row.resourceId === claim.id));
      await assert.rejects(customer.call('getVisitorItinerary', target), { code: 'UNAUTHENTICATED' });
      const otherTarget = { ...target, memberId: invitation.members[1].memberId };
      const other = await issue(first.headers, otherTarget);
      assert.equal(other.statusCode, 200);
      assert.equal((await redeem(new URL(other.json().url).hash.slice(1), headers)).statusCode, 409);
      await first.api.call('revokeVisitMember', { ...otherTarget, expectedVersion: 1 }, command());
      assert.equal((await redeem(new URL(other.json().url).hash.slice(1))).statusCode, 403);
      const noService = { ...target, memberId: invitation.members[3].memberId };
      await front.call('checkOutVisitor', { ...noService, expectedVersion: 1 }, command());
      assert.equal((await issue(first.headers, noService)).statusCode, 403);
      assert.equal((await app.inject({ method: 'POST', url: '/_auth/visitor/logout',
        headers: { ...headers, origin, 'x-rmz-session-id': guest.sessionId }, payload: {} })).statusCode, 200);
      assert.ok(!await auth.currentBySessionId(guest.sessionId, undefined, guest));
      await renew();
      const recovered = await snapshot();
      assert.equal(recovered.visitor, undefined);
      assert.deepEqual(recovered.outstandingVisitor?.map(row => row.kind), remaining.outstandingVisitor?.map(row => row.kind));
      assert.ok(!recovered.authorities.some(actor => actor.permissions.some(permission =>
        permission.endsWith('issueCampusCredential') || permission.endsWith('getVisitorItinerary'))));
      const claimOwner = api(guest, recovered.authorities.find(actor => actor.resource === 'desk-a')!);
      assert.equal((await claimOwner.call('getItemClaim', { id: claim.id })).ownership, 'Withheld');
      const pickupOwner = api(guest, recovered.authorities.find(actor => actor.resource === order.orderId)!);
      assert.equal((await pickupOwner.call('getFoodOrder', { id: order.orderId })).status, 'READY');
      const debtor = api(guest, recovered.authorities.find(actor => actor.resource === vehicle.id)!);
      const debt = { id: exit.settlement.obligationId };
      const methods = await debtor.call('getPaymentMethods', debt);
      assert.ok(methods.methods.some(method => method.method === 'CARD'));
      await debtor.call('startPaymentAttempt', { ...debt, method: 'CARD', expectedVersion: methods.version }, command());
      assert.equal((await debtor.call('getPaymentIntent', debt)).status, 'CONFIRMED');
      assert.ok(!(await snapshot()).outstandingVisitor?.some(row => row.resourceId === vehicle.id));
      assert.throws(() => parseGuestRequest({ ...target, guestId: 'pilot-visitor' }));
      assert.throws(() => parseGuestResult({ expiresAt, url: 'https://other.invalid/invitation#' + proof }, origin));
    } finally {
      await app.close();
      await runtime.close();
    }
  });
});
