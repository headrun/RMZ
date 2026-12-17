import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { operations, type Authority } from '@rmz/contracts';
import { createApiClient, type ApiRequest } from '../../../packages/api-clients/src/index.ts';
import { serviceNames } from '../../../packages/platform-runtime/src/index.ts';
import { createAdminPasswordVerifier } from '../../../services/identity-and-tenancy/src/index.ts';
import { withPilotCluster } from '../database/fixture.ts';
import { pilotPools } from '../database/pools.ts';
import { createCampusRuntime, type CampusSession } from './index.ts';
import './import-refusal.test.ts';
import './import-cases.test.ts';

test('private pilot gateways, grants, PostgreSQL receipts and recovery', async t => {
  await withPilotCluster(async db => {
    const keys = new Map(serviceNames.map(name => [name, randomBytes(32)]));
    const password = randomBytes(32).toString('base64url');
    const admin = { totpSecret: randomBytes(32), passwordVerifier: await createAdminPasswordVerifier(password) };
    const active = new Map<string, CampusSession>();
    const duties = new Map<string, string>();
    function open(portal: string, sessionId: string = randomUUID(), mfaVerified = false) {
      const session = { sessionId, portal, expiresAtMs: Date.now() + 900_000, mfaVerified };
      active.set(sessionId, session);
      return session;
    }
    const launch = (pool: typeof db.pool) => createCampusRuntime({
      admin, pool, key: name => keys.get(name)!,
      current: async (session, signal) => active.get(session.sessionId) === session && !signal.aborted,
      async bindDuty(session, grantId, signal) {
        if (signal?.aborted || active.get(session.sessionId) !== session) return false;
        if (!duties.has(session.sessionId)) duties.set(session.sessionId, grantId);
        return duties.get(session.sessionId) === grantId;
      },
    });
    let runtime = await launch(db.pool);
    async function customer() {
      const challenge: { challengeId: string; otp: string }[] = [];
      await runtime.identity.request('customer', async message => { challenge.push(message); });
      const { challengeId, otp } = challenge[0];
      const signed = await runtime.identity.verify('customer', { challengeId, otp });
      assert.equal(signed.principal, 'pilot-employee');
      return open('customer', signed.sessionId);
    }
    function client(session: CampusSession, actor: Authority, change?: (headers: Record<string, string>) => void) {
      return createApiClient({
        authority: actor, correlationId: randomUUID,
        async transport(request: ApiRequest) {
          const headers = { ...request.headers as Record<string, string>,
            'x-rmz-grant-id': actor.grantId, 'x-rmz-session-id': session.sessionId };
          change?.(headers);
          const response = await runtime.request(session, { ...request, headers });
          return { status: response.status, headers: response.headers, body: response.body && JSON.parse(response.body) };
        },
      });
    }
    try {
      // A session from before customer federation has no S01 employment.
      assert.deepEqual(await runtime.authorities(open('customer')), []);
      const employee = await customer();
      const [identity, tower, food] = await runtime.authorities(employee);
      const portal = client(employee, identity);
      const profile = await portal.call('getIdentitySession', {});
      assert.equal(profile.sessionId, employee.sessionId);
      assert.equal(profile.grants.length, 7);
      const choices = await portal.call('getConsentChoices', {});
      assert.equal(choices.choices.length, 2);
      const [choice] = choices.choices;
      assert.equal(choice.decision, 'UNANSWERED');
      const consent = { id: choice.purposeId, expectedVersion: choice.version,
        noticeVersion: choice.noticeVersion, decision: 'ACCEPTED' as const };
      const consentCommand = { idempotencyKey: randomUUID() };
      const accepted = await portal.call('setConsentChoice', consent, consentCommand);
      assert.equal(accepted.decision, 'ACCEPTED');
      assert.deepEqual(await portal.call('setConsentChoice', consent, consentCommand), accepted);
      assert.equal((await runtime.outcome(employee, identity.grantId, 'setConsentChoice', consentCommand.idempotencyKey)).status,
        'CONFIRMED');
      await assert.rejects(client(employee, tower).call('getConsentChoices', {}), { code: 'FORBIDDEN' });
      const request = await portal.call('requestIdentityPrivacy', { request: { kind: 'ACCESS' } },
        { idempotencyKey: randomUUID() });
      assert.deepEqual(await portal.call('getIdentityPrivacy', { id: request.requestId }), request);
      assert.deepEqual((await runtime.authorities(open('tenant'))), []);
      assert.deepEqual((await runtime.authorities(open('admin', randomUUID(), true))), []);
      const workplace = client(employee, tower);
      const command = { idempotencyKey: randomUUID() };
      const details = { title: 'Service request', details: 'Tap below stairs', locationId: 'lobby-a', requestRef: randomUUID() };
      const opened = await workplace.call('createServiceRequest', details, command);
      assert.equal(opened.state, 'OPEN');
      assert.equal((await workplace.call('getServiceRequest', { id: opened.id })).details, details.details);
      assert.equal((await runtime.outcome(employee, tower.grantId, 'createServiceRequest', command.idempotencyKey)).status, 'CONFIRMED');
      assert.equal((await runtime.outcome(employee, identity.grantId, 'createServiceRequest', command.idempotencyKey)).status, 'PENDING');
      const cafeteria = client(employee, food);
      const menu = await cafeteria.call('getOutletMenu', { id: food.resource });
      assert.equal(menu.items.length, 3);
      const cart = await cafeteria.call('quoteFoodCart', {
        id: food.resource, expectedVersion: menu.version, lines: [{ sku: 'coffee', quantity: 1 }],
      }, { idempotencyKey: randomUUID() });
      const order = await cafeteria.call('placeFoodOrder', {
        cartId: cart.cartId, expectedVersion: cart.version, fulfilment: { mode: 'PICKUP' },
      }, { idempotencyKey: randomUUID() });
      assert.equal((await cafeteria.call('getFoodOrder', { id: order.orderId })).status, 'READY');
      await t.test('checkout uses the original purchase and scoped synthetic method', async () => {
        const quoted = await cafeteria.call('quoteFoodCart', {
          id: food.resource, expectedVersion: menu.version, lines: [{ sku: 'lunch', quantity: 1 }],
        }, { idempotencyKey: randomUUID() });
        const selected = await cafeteria.call('placeFoodOrder', {
          cartId: quoted.cartId, expectedVersion: quoted.version, fulfilment: { mode: 'PICKUP' }, checkout: 'SELECT_METHOD',
        }, { idempotencyKey: randomUUID() });
        const source = { sourceType: 'FOOD' as const, sourceId: selected.orderId };
        assert.equal((await cafeteria.call('getFoodOrder', { id: selected.orderId })).status, 'AWAITING_FUNDING');
        await assert.rejects(workplace.call('createPaymentIntent', source, { idempotencyKey: randomUUID() }), { code: 'FORBIDDEN' });
        const intent = await cafeteria.call('createPaymentIntent', source, { idempotencyKey: randomUUID() });
        const id = intent.obligationId;
        assert.equal(intent.cashDuePaise, quoted.grossPaise);
        await cafeteria.call('startPaymentAttempt', { id, expectedVersion: intent.version, method: 'MEAL_CARD' },
          { idempotencyKey: randomUUID() });
        const failed = await cafeteria.call('getPaymentIntent', { id });
        assert.equal(failed.latestAttempt?.status, 'DECLINED');
        assert.equal(failed.receiptId, undefined);
        const card = await cafeteria.call('startPaymentAttempt', { id, expectedVersion: failed.version, method: 'CARD' },
          { idempotencyKey: randomUUID() });
        const paid = await cafeteria.call('getPaymentIntent', { id });
        assert.equal(paid.status, 'COMMITTED');
        assert.equal(paid.latestAttempt?.attemptId, card.attempt.attemptId);
        assert.ok(paid.receiptId);
        assert.deepEqual(await cafeteria.call('getPaymentIntent', { id }), paid);
        assert.equal((await cafeteria.call('getFoodOrder', { id: selected.orderId })).status, 'READY');
      });
      const runner = open('delivery-runner');
      const [courier, alternate] = await runtime.authorities(runner);
      assert.ok((await client(runner, courier).call('listDeliveryJobs', {})).items.length >= 1);
      assert.notEqual(courier.principal, alternate.principal);
      assert.notEqual(courier.shiftId, alternate.shiftId);
      await assert.rejects(client(runner, alternate).call('listDeliveryJobs', {}), { code: 'FORBIDDEN' });
      const replacement = open('delivery-runner');
      const [, incoming] = await runtime.authorities(replacement);
      await client(replacement, incoming).call('listDeliveryJobs', {});
      for (const [header, value] of [['x-campus-id', 'other-campus'], ['x-tenant-id', 'foreign'],
        ['x-rmz-grant-id', courier.grantId], ['x-rmz-session-id', runner.sessionId]]) {
        const wrong = client(employee, tower, headers => { headers[header] = value; });
        await assert.rejects(wrong.call('listServiceRequests', { openOnly: true }), { code: header === 'x-rmz-session-id'
          ? 'UNAUTHENTICATED' : 'FORBIDDEN' });
      }
      const visitor = open('visitor');
      const guest = await runtime.context(visitor);
      assert.ok(guest.visitor);
      const [invitation, limited] = guest.authorities;
      const itinerary = client(visitor, invitation);
      assert.equal((await itinerary.call('getVisitorItinerary', {
        id: guest.visitor.visitId, memberId: guest.visitor.memberId,
      })).memberId, guest.visitor.memberId);
      await assert.rejects(itinerary.call('getVisitorItinerary', {
        id: guest.visitor.visitId, memberId: 'other',
      }), { code: 'FORBIDDEN' });
      assert.equal((await itinerary.call('getOutletMenu', { id: 'outlet-a' })).items.length, 3);
      await client(visitor, limited).call('getIndoorRoute', guest.visitor.route);
      const partner = open('partner');
      const [merchant, organiser] = await runtime.authorities(partner);
      await client(partner, merchant).call('getOutletStock', { id: merchant.resource });
      await t.test('pickup refusal and collection have separate receipts. Only collected orders can be rated', async () => {
        const cafe = client(partner, merchant);
        const rating = { kind: 'OUTLET' as const, evidenceId: order.orderId, score: 4 };
        await assert.rejects(portal.call('submitRating', rating, { idempotencyKey: randomUUID() }), { code: 'CONFLICT' });
        const { code, version } = await cafeteria.call('getFoodPickupCode', { id: order.orderId });
        const key = randomUUID();
        const redemption = { id: order.orderId, expectedVersion: version, code };
        await assert.rejects(cafe.call('redeemFoodPickup', { ...redemption, code: code === '000000' ? '111111' : '000000' },
          { idempotencyKey: key }), { code: 'FORBIDDEN' });
        assert.equal((await runtime.outcome(partner, merchant.grantId, 'redeemFoodPickup', key)).status, 'REJECTED');
        assert.equal((await runtime.outcome(partner, organiser.grantId, 'redeemFoodPickup', key)).status, 'PENDING');
        const success = randomUUID();
        const collected = await cafe.call('redeemFoodPickup', redemption, { idempotencyKey: success });
        assert.equal(collected.status, 'COLLECTED');
        assert.equal((await runtime.outcome(partner, merchant.grantId, 'redeemFoodPickup', success)).status, 'CONFIRMED');
        const send = { idempotencyKey: randomUUID() };
        const receipt = await portal.call('submitRating', rating, send);
        assert.deepEqual(await portal.call('submitRating', rating, send), receipt);
        const result = await cafe.call('getRatingSummary', { kind: 'OUTLET', id: merchant.resource });
        assert.equal(result.count, 1);
        assert.equal(result.scoreSum, rating.score);
      });
      await t.test('notification activity is assembled under the requester’s scoped owner grants', async () => {
        const { items } = await portal.call('listActivityNotifications', {});
        const item = items.find(row => row.target === 'ORDER' && row.targetId === order.orderId);
        assert.ok(item && !item.read);
        assert.ok(items.some(row => row.target === 'REPAIR' && row.targetId === opened.id));
        const key = randomUUID();
        const read = await portal.call('markNotificationsRead', { ids: [item.id] }, { idempotencyKey: key });
        assert.deepEqual(read.ids, [item.id]);
        assert.ok((await portal.call('listActivityNotifications', {})).items.find(row => row.id === item.id)?.read);
        assert.equal((await runtime.outcome(employee, identity.grantId, 'markNotificationsRead', key)).status, 'CONFIRMED');
        await assert.rejects(workplace.call('listActivityNotifications', {}), { code: 'FORBIDDEN' });
      });
      await assert.rejects(client(partner, organiser).call('createCampusEvent',
        { ...operations.createCampusEvent.example.input, pricePaise: 12345 },
        { idempotencyKey: randomUUID() }), { code: 'FORBIDDEN' });
      const security = open('security');
      const [guard] = await runtime.authorities(security);
      const frontOffice = open('front-office');
      const [reception] = await runtime.authorities(frontOffice);
      const managerShift = open('front-office');
      const [, lobby] = await runtime.authorities(managerShift);
      const facilities = open('facilities');
      const [technician] = await runtime.authorities(facilities);
      const mobility = open('parking-valet');
      const [attendant] = await runtime.authorities(mobility);
      await Promise.all([
        client(mobility, attendant).call('getParkingAvailability', {}),
        client(facilities, technician).call('listServiceRequests', { openOnly: true }),
        client(frontOffice, reception).call('listParcels', {}),
        client(managerShift, lobby).call('listServiceRequests', { openOnly: true }),
        client(security, guard).call('listIncidentAlerts', {}),
      ]);
      await assert.rejects(cafeteria.call('getOutletMenu', { id: 'other' }), { code: 'FORBIDDEN' });
      const desk = client(frontOffice, reception);
      const pass = await itinerary.call('issueCampusCredential', {
        issuanceId: randomUUID(), medium: 'ROTATING_QR',
      }, { idempotencyKey: randomUUID() });
      const { validationId } = await desk.call('validateCampusPass', {
        readerId: reception.resource, scanId: randomUUID(), presentationRef: pass.presentationRef,
      }, { idempotencyKey: randomUUID() });
      const [scan] = await Promise.all([
        desk.call('resolveVisitorScan', { id: validationId }),
        itinerary.call('listCampusAlerts', {}),
      ]);
      assert.equal(scan.target.id, guest.visitor.visitId);
      const target = { id: guest.visitor.visitId, memberId: guest.visitor.memberId };
      const arrival = await desk.call('checkInVisitor', {
        ...target, validationId, expectedVersion: guest.visitor.version,
      }, { idempotencyKey: randomUUID() });
      assert.equal(arrival.state, 'ARRIVED');
      await assert.rejects(itinerary.call('getVisitorItinerary', target), { code: 'FORBIDDEN' });
      const [renewed] = await runtime.authorities(visitor);
      assert.notEqual(renewed.grantId, invitation.grantId);
      assert.equal((await client(visitor, renewed).call('getVisitorItinerary', target)).version, arrival.version);
      await desk.call('checkOutVisitor', { ...target, expectedVersion: arrival.version }, { idempotencyKey: randomUUID() });
      assert.deepEqual(await runtime.authorities(visitor), []);

      const reviewCommand = { idempotencyKey: randomUUID() };
      assert.deepEqual(await portal.call('getMyAccessReview', {}), {});
      await assert.rejects(workplace.call('requestAccessReview', {}, reviewCommand), { code: 'FORBIDDEN' });
      const review = await portal.call('requestAccessReview', {}, reviewCommand);
      assert.equal(review.state, 'PENDING');
      assert.deepEqual(await portal.call('requestAccessReview', {}, reviewCommand), review);
      assert.deepEqual((await portal.call('getMyAccessReview', {})).review, review);
      const reviewKey = reviewCommand.idempotencyKey;
      const receipt = await portal.call('getIdentityOperation', { id: reviewKey });
      assert.equal(receipt.state, 'COMMITTED');
      assert.equal(receipt.resultRef, review.caseId);
      assert.equal((await runtime.outcome(employee, identity.grantId, 'requestAccessReview', reviewKey)).status, 'CONFIRMED');
      assert.equal((await runtime.outcome(employee, tower.grantId, 'requestAccessReview', reviewKey)).status, 'PENDING');
      await assert.rejects(portal.call('listVerificationCases', {}), { code: 'FORBIDDEN' });

      await t.test('S01 factors authorize one administrator portal and grant at a time', async clock => {
        // Keep the first three-factor exchange inside one real OTP time window,
        // then move to the next counter for the second authenticated session.
        const now = Date.now();
        clock.mock.timers.enable({ apis: ['Date'], now });
        async function signIn(portal: string) {
          const challenge: { challengeId: string; otp: string }[] = [];
          await runtime.identity.request(portal, async message => { challenge.push(message); });
          const epoch = Buffer.alloc(8);
          epoch.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
          const mac = createHmac('sha256', admin.totpSecret).update(epoch).digest();
          const totp = String((mac.readUInt32BE(mac[31] & 15) & 0x7fffffff) % 100000000).padStart(8, '0');
          const { challengeId, otp } = challenge[0];
          const signed = await runtime.identity.verify(portal, { challengeId, otp, password, totp });
          return open(portal, signed.sessionId, true);
        }
        const member = await signIn('tenant');
        const tenant = await runtime.context(member);
        assert.equal(tenant.tenant?.level, 3);
        const manager = client(member, tenant.authorities[0]);
        assert.equal((await manager.call('getIdentitySession', {})).grants[0].role, 'tenant-admin');
        await assert.rejects(manager.call('offboardEmployee', { id: 'employment-headrun', expectedVersion: 1 },
          { idempotencyKey: randomUUID() }), { code: 'FORBIDDEN' });
        await assert.rejects(manager.call('getEmployeeDeparture', { id: 'employment-headrun' }), { code: 'FORBIDDEN' });
        await assert.rejects(manager.call('getConsentChoices', {}), { code: 'FORBIDDEN' });
        const employee = { name: 'Test Member', employeeNumber: 'SYN-1', workEmail: 'tester@example.invalid' };
        await assert.rejects(manager.call('importEmployees', {
          batchRef: randomUUID(), source: { kind: 'INDIVIDUAL', employee: { ...employee, workEmail: 'tester@example.org' } },
        }, { idempotencyKey: randomUUID() }), { code: 'FORBIDDEN' });
        const batch = await manager.call('importEmployees', {
          batchRef: randomUUID(), source: { kind: 'INDIVIDUAL', employee },
        }, { idempotencyKey: randomUUID() });
        assert.equal(batch.ready, 1);
        assert.equal((await manager.call('getEmployeeImport', { id: batch.importId })).state, 'REVIEW');
        clock.mock.timers.setTime(now + 31_000);
        const administrator = await signIn('admin');
        const context = await runtime.context(administrator);
        const site = client(administrator, context.authorities[0]);
        assert.equal((await site.call('getIdentitySession', {})).grants[0].role, 'site-admin');
        await assert.rejects(site.call('getMyAccessReview', {}), { code: 'FORBIDDEN' });
        const [queued] = (await site.call('listVerificationCases', {})).cases;
        assert.equal(queued.caseId, review.caseId);
        const decision = { id: queued.caseId, expectedVersion: queued.version, evidenceRef: queued.evidenceRef,
          decision: 'APPROVE' as const };
        for (const denied of [manager, portal]) {
          await assert.rejects(denied.call('decideVerification', decision, { idempotencyKey: randomUUID() }), { code: 'FORBIDDEN' });
        }
        const approved = await site.call('decideVerification', decision, { idempotencyKey: randomUUID() });
        assert.equal(approved.caseId, review.caseId);
        assert.equal(approved.state, 'APPROVED');
        assert.equal(approved.version, review.version + 1);
        assert.deepEqual((await site.call('listVerificationCases', {})).cases, []);
        const latest = (await portal.call('getMyAccessReview', {})).review;
        assert.equal(latest?.state, 'APPROVED');
        assert.equal(latest?.caseId, review.caseId);
        assert.ok(latest?.decidedAt);
        assert.ok(context.admin?.publicationId);
        const editor = client(administrator, context.authorities.find(a => a.role === 'content')!);
        assert.equal((await editor.call('previewPublication', { id: context.admin.publicationId })).id,
          context.admin.publicationId);
        assert.equal(await runtime.identity.current('admin', member.sessionId), false);
        await runtime.identity.revoke('tenant', member.sessionId);
        assert.equal((await runtime.authorities(member)).length, 0);
        await runtime.identity.revoke('admin', administrator.sessionId);
        assert.equal((await runtime.authorities(administrator)).length, 0);
      });

      await runtime.close();
      const pools = pilotPools(db.config);
      try {
        runtime = await launch(pools.pool);
        assert.deepEqual(await workplace.call('createServiceRequest', details, command), opened);
        await runtime.identity.revoke('customer', employee.sessionId);
        assert.deepEqual(await runtime.authorities(employee), []);
        assert.equal((await runtime.outcome(employee, identity.grantId, 'setConsentChoice', consentCommand.idempotencyKey)).status,
          'PENDING');
        active.delete(employee.sessionId);
        const next = await customer();
        const nextPortal = client(next, (await runtime.authorities(next))[0]);
        const completed = (await nextPortal.call('getMyAccessReview', {})).review;
        assert.equal(completed?.caseId, review.caseId);
        assert.equal(completed?.state, 'APPROVED');
        const persisted = await nextPortal.call('getConsentChoices', {});
        assert.equal(persisted.choices.find(row => row.purposeId === choice.purposeId)?.decision, 'ACCEPTED');
        const withdrawn = await nextPortal.call('setConsentChoice', { ...consent, expectedVersion: accepted.version,
          decision: 'WITHDRAWN' }, { idempotencyKey: randomUUID() });
        assert.equal(withdrawn.decision, 'WITHDRAWN');
        await assert.rejects(workplace.call('getServiceRequest', { id: opened.id }), { code: 'UNAUTHENTICATED' });
        assert.equal((await runtime.outcome(next, tower.grantId, 'createServiceRequest', command.idempotencyKey)).status, 'CONFIRMED');
        assert.equal((await runtime.outcome(next, tower.grantId, 'createServiceRequest', randomUUID())).status, 'PENDING');
      } finally { await runtime.close(); await pools.close(); }
    } finally { await runtime.close(); }
  });
});

test('two S01 members keep separate data and receipts, and a named duty follows its current assignment', async () => {
  await withPilotCluster(async db => {
    const password = randomBytes(32).toString('base64url');
    const admin = { totpSecret: randomBytes(32), passwordVerifier: await createAdminPasswordVerifier(password) };
    const active = new Map<string, string>();
    let duty: CampusSession['staff'];
    const runtime = await createCampusRuntime({
      admin, pool: db.pool, key: () => randomBytes(32), memberDomain: 'headrun.com',
      current: async (login, signal) => !signal.aborted && active.get(login.sessionId) === login.portal,
      staffDirectory: async () => duty ? [duty] : [],
    });
    function login(session: CampusSession) {
      active.set(session.sessionId, session.portal);
      return session;
    }
    function client(session: CampusSession, actor: Authority) {
      return createApiClient({
        authority: actor, correlationId: randomUUID,
        async transport(request) {
          const headers = { ...request.headers, 'x-rmz-grant-id': actor.grantId, 'x-rmz-session-id': session.sessionId };
          const reply = await runtime.request(session, { ...request, headers });
          return { status: reply.status, headers: reply.headers, body: reply.body && JSON.parse(reply.body) };
        },
      });
    }
    const site = { tenant: 'headrun', campus: 'headrun-pilot' };
    const challenge = async (issue: (deliver: (message: { challengeId: string; otp: string }) => Promise<void>) =>
      Promise<void>) => {
      const sent: { challengeId: string; otp: string }[] = [];
      await issue(async ({ challengeId, otp }) => { sent.push({ challengeId, otp }); });
      assert.equal(sent.length, 1);
      return sent[0];
    };
    try {
      const identity = runtime.identity;
      const members = identity.members;
      assert(members);
      const proof = await challenge(deliver => identity.request('tenant', deliver));
      const epoch = Buffer.alloc(8);
      epoch.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
      const mac = createHmac('sha256', admin.totpSecret).update(epoch).digest();
      const totp = String((mac.readUInt32BE(mac[31] & 15) & 0x7fffffff) % 100000000).padStart(8, '0');
      const verified = await identity.verify('tenant', { ...proof, password, totp });
      const employer = login({ ...site, ...verified, portal: 'tenant', role: 'tenant-admin', mfaVerified: true,
        evaluator: true, expiresAtMs: Date.now() + 600_000 });
      const hr = client(employer, (await runtime.authorities(employer))[0]);
      const employees = ['alpha', 'beta'].map((name, index) => ({
        name: 'Synthetic ' + name, employeeNumber: 'SYN-' + index, workEmail: 'test-' + name + '@headrun.com',
      }));
      const batch = await hr.call('importEmployees', { batchRef: randomUUID(), source: { kind: 'BULK', rows: employees } },
        { idempotencyKey: randomUUID() });
      assert.equal(batch.ready, 2);
      await hr.call('confirmEmployeeImport', { id: batch.importId, expectedVersion: batch.version },
        { idempotencyKey: randomUUID() });
      const roster = await runtime.context(employer);
      assert.equal(roster.tenant?.assignment.people.length, 2);
      assert(!JSON.stringify(roster).includes('@'));
      async function open(workEmail: string) {
        const result = await members!.verify(await challenge(deliver => members!.request(workEmail, deliver)));
        assert(result.state === 'SIGNED_IN');
        const { principal, sessionId } = result.record.authority;
        const session = login({ ...site, portal: 'customer', role: 'employee', principal, sessionId,
          expiresAtMs: Date.now() + 600_000, mfaVerified: false });
        const context = await runtime.context(session);
        const [primary, tower] = context.authorities;
        assert.equal(context.authorities.length, 7);
        assert.equal(context.member?.displayName, 'Employee ' + primary.resource.slice(0, 8).toUpperCase());
        assert(!JSON.stringify(context).includes('@'));
        assert(context.authorities.every(actor => actor.principal === principal && actor.role === 'employee'));
        assert(roster.tenant?.assignment.people.some(person => person.id === primary.resource && person.principal === principal));
        return { session, primary, tower, identity: client(session, primary), workplace: client(session, tower) };
      }
      const a = await open(employees[0].workEmail);
      const b = await open(employees[1].workEmail);
      assert.notEqual(a.primary.principal, b.primary.principal);
      assert.notEqual(a.tower.grantId, b.tower.grantId);
      const projected = await a.identity.call('getIdentitySession', {});
      assert.equal(projected.uid, a.primary.principal);
      assert(projected.grants.every(row => row.level === 1 && row.role === 'employee'));
      await assert.rejects(client(b.session, a.primary).call('getIdentitySession', {}), { code: 'FORBIDDEN' });
      await assert.rejects(a.identity.call('listVerificationCases', {}), { code: 'FORBIDDEN' });
      for (const change of [{ portal: 'security', role: 'guard' }, { tenant: 'foreign' }, { campus: 'foreign' },
        { principal: b.primary.principal }, { principal: 'pilot-employee', evaluator: true as const }]) {
        assert.deepEqual(await runtime.authorities({ ...a.session, ...change }), []);
      }
      const key = randomUUID();
      const opened = await a.workplace.call('createServiceRequest', {
        title: 'Synthetic test', details: 'Tap by the stairs', locationId: 'lobby-a', requestRef: randomUUID(),
      }, { idempotencyKey: key });
      assert.equal((await a.workplace.call('getServiceRequest', { id: opened.id })).id, opened.id);
      assert(!(await b.workplace.call('listServiceRequests', { openOnly: true })).requests.some(row => row.id === opened.id));
      await assert.rejects(b.workplace.call('getServiceRequest', { id: opened.id }), { code: 'FORBIDDEN' });
      const ownInbox = await a.identity.call('listActivityNotifications', {});
      const otherInbox = await b.identity.call('listActivityNotifications', {});
      assert(ownInbox.items.some(row => row.target === 'REPAIR' && row.targetId === opened.id));
      assert(!otherInbox.items.some(row => row.targetId === opened.id));
      assert.equal((await runtime.outcome(a.session, a.tower.grantId, 'createServiceRequest', key)).status, 'CONFIRMED');
      assert.equal((await runtime.outcome(b.session, b.tower.grantId, 'createServiceRequest', key)).status, 'PENDING');
      const selected = { ...site, portal: 'security', role: 'guard', resource: 'gate-a' };
      duty = { portal: selected.portal, role: selected.role, resource: selected.resource, slotId: 'pilot-guard-gate-a',
        principal: b.primary.principal, employmentId: b.primary.resource, revision: 1,
        startsAtMs: Date.now() - 1000, endsAtMs: Date.now() + 300_000 };
      const proofB = await challenge(deliver => members.request(employees[1].workEmail, deliver));
      const staffLogin = await members.verify(proofB);
      assert(staffLogin.state === 'SIGNED_IN');
      const { principal, sessionId } = staffLogin.record.authority;
      assert.equal(principal, b.primary.principal);
      assert.notEqual(sessionId, b.session.sessionId);
      assert.deepEqual(await runtime.authorities({ ...b.session, ...selected, staff: duty }), []);
      const staff = login({ ...selected, principal, sessionId, mfaVerified: false,
        expiresAtMs: Date.now() + 600_000, staff: duty });
      const guards = await runtime.authorities(staff);
      assert.equal(guards.length, 1);
      assert.equal(guards[0].role, 'guard');
      assert.equal(guards[0].principal, b.primary.principal);
      // The deployed platform freezes its options before the first sign-in.
      // S03 still needs the current operator and duty window for each call.
      const guard = client(staff, guards[0]);
      const id = 'patrol-' + guards[0].shiftId;
      const round = await guard.call('getPatrolRound', { id });
      assert.equal(round.roundId, id);
      assert.equal(Date.parse(round.dueAt), duty.endsAtMs);
      assert.deepEqual(round.remainingCheckpointIds, ['north-a', 'lobby-a']);
      assert.equal((await guard.call('listGateExceptions', { id: 'gate-a' })).entryCount, 0);
      await assert.rejects(guard.call('listGateExceptions', { id: 'desk-a' }), { code: 'FORBIDDEN' });
      const sos = await a.identity.call('createIncident', { signalId: randomUUID() }, { idempotencyKey: randomUUID() });
      assert((await guard.call('listIncidentAlerts', {})).alerts.some(row => row.incidentId === sos.incidentId));
      assert(!(await b.identity.call('listIncidentAlerts', {})).alerts.some(row => row.incidentId === sos.incidentId));
      const accepted = await guard.call('acceptIncident', { id: sos.incidentId, expectedVersion: sos.version },
        { idempotencyKey: randomUUID() });
      assert.equal(accepted.state, 'ACKNOWLEDGED');
      await assert.rejects(client(staff, b.primary).call('getIdentitySession', {}), { code: 'FORBIDDEN' });
      duty = { ...duty, revision: 2 };
      assert.deepEqual(await runtime.authorities(staff), []);
      await assert.rejects(guard.call('getPatrolRound', { id }), { code: 'UNAUTHENTICATED' });
      await assert.rejects(guard.call('listIncidentAlerts', {}), { code: 'UNAUTHENTICATED' });
      duty = undefined;
      assert.equal((await runtime.authorities(b.session)).length, 7);
      await hr.call('offboardEmployee', { id: a.primary.resource, expectedVersion: 1 }, { idempotencyKey: randomUUID() });
      assert.deepEqual(await runtime.authorities(a.session), []);
      assert.equal((await runtime.outcome(a.session, a.tower.grantId, 'createServiceRequest', key)).status, 'PENDING');
      await assert.rejects(a.workplace.call('getServiceRequest', { id: opened.id }), { code: 'UNAUTHENTICATED' });
      assert.equal((await runtime.context(employer)).tenant?.assignment.people.length, 1);
      assert.equal((await b.identity.call('getIdentitySession', {})).uid, b.primary.principal);
      active.delete(b.session.sessionId);
      assert.deepEqual(await runtime.authorities(b.session), []);
    } finally { await runtime.close(); }
  });
});
