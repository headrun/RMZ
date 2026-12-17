import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { operations, type Authority } from '@rmz/contracts';
import { createApiClient } from '../../../../packages/api-clients/src/index.ts';
import { serviceNames } from '../../../../packages/platform-runtime/src/index.ts';
import { createAdminPasswordVerifier } from '../../../../services/identity-and-tenancy/src/index.ts';
import { withPilotCluster } from '../../database/fixture.ts';
import { pilotPools } from '../../database/pools.ts';
import { createCampusRuntime, type CampusSession } from '../../runtime/index.ts';
import { openStudioAt } from '../commerce/catalogue.ts';
import { communityOptions } from '../community.ts';
import { dayMs, site } from './scope.ts';
import { businessDay } from './summaries.ts';

const command = () => ({ idempotencyKey: randomUUID() });

test('a newly verified primary grant owns activity and preferences until it is revoked', async () => {
  const employee = {
    ...site, role: 'employee', resource: randomUUID(), principal: randomUUID(), grantId: randomUUID(),
    grantVersion: 1, permissions: [operations.getNotificationPreferences.permission,
      operations.listActivityNotifications.permission],
  };
  const actor = { ...employee, sessionId: randomUUID() };
  let active = true;
  const { notifications } = communityOptions({
    employee: principal => active && principal === employee.principal ? employee : undefined,
    assigned: () => true, current: () => true,
    async readForMember() { throw new Error('Invalid grants must be rejected before owner reads'); },
  });
  const intent = { ...site, id: randomUUID(), recipientId: actor.principal, source: 'bookings',
    resource: 'tower-a', purpose: 'REMINDER', businessKey: randomUUID(), channel: 'EMAIL' as const,
    expiresAt: new Date(Date.now() + 30_000).toISOString(), accountId: randomUUID() };
  assert.equal(notifications.preferenceResource(intent), actor.resource);
  assert.equal(notifications.preferenceResource({ ...intent, campus: 'foreign' }), undefined);
  assert.equal(notifications.active(actor, 'listActivityNotifications'), true);
  assert.equal(notifications.active({ ...actor, grantVersion: 2 }, 'listActivityNotifications'), false);
  assert.equal(notifications.active({ ...actor, resource: 'tower-a' }, 'listActivityNotifications'), false);
  assert.equal(notifications.active({ ...actor, principal: randomUUID() }, 'listActivityNotifications'), false);
  assert.equal(notifications.active({ ...actor, tenant: 'foreign' }, 'listActivityNotifications'), false);
  active = false;
  assert.equal(notifications.preferenceResource(intent), undefined);
  assert.equal(notifications.active(actor, 'listActivityNotifications'), false);
  await assert.rejects(notifications.activity(actor), { code: 'FORBIDDEN' });
});

test('reports reconcile owner transactions through the pilot gateway, including claimed downloads', async t => {
  await withPilotCluster(async db => {
    const keys = new Map(serviceNames.map(name => [name, randomBytes(32)]));
    const password = randomBytes(32).toString('base64url');
    const admin = { totpSecret: randomBytes(32), passwordVerifier: await createAdminPasswordVerifier(password) };
    const active = new Set<CampusSession>();
    const duties = new Map<string, string>();
    const session = (portal: string, sessionId: string = randomUUID(), mfaVerified = false) => {
      const value = { portal, sessionId, mfaVerified, expiresAtMs: Date.now() + 900_000 };
      active.add(value);
      return value;
    };
    const launch = (pool: typeof db.pool) => createCampusRuntime({
      admin, pool, key: name => keys.get(name)!,
      current: async (member, signal) => active.has(member) && !signal.aborted,
      async bindDuty(member, grantId, signal) {
        if (signal?.aborted || !active.has(member)) return false;
        if (!duties.has(member.sessionId)) duties.set(member.sessionId, grantId);
        return duties.get(member.sessionId) === grantId;
      },
    });
    let runtime = await launch(db.pool);
    let reopened: ReturnType<typeof pilotPools> | undefined;
    async function signIn(portal: 'admin' | 'tenant' | 'customer') {
      const challenge: { challengeId: string; otp: string }[] = [];
      await runtime.identity.request(portal, async message => { challenge.push(message); });
      const epoch = Buffer.alloc(8);
      epoch.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
      const mac = createHmac('sha256', admin.totpSecret).update(epoch).digest();
      const totp = String((mac.readUInt32BE(mac[31] & 15) & 0x7fffffff) % 100000000).padStart(8, '0');
      const { challengeId, otp } = challenge[0];
      const mfa = portal !== 'customer';
      const signed = await runtime.identity.verify(portal, { challengeId, otp, ...(mfa && { password, totp }) });
      return session(portal, signed.sessionId, mfa);
    }
    function client(member: CampusSession, authority: Authority) {
      return createApiClient({
        authority, correlationId: randomUUID,
        async transport(request) {
          const headers = { ...request.headers, 'x-rmz-grant-id': authority.grantId, 'x-rmz-session-id': member.sessionId };
          const response = await runtime.request(member, { ...request, headers });
          return { status: response.status, headers: response.headers, body: response.body && JSON.parse(response.body) };
        },
      });
    }
    try {
      const employee = await signIn('customer');
      const [identity, tower, food] = await runtime.authorities(employee);
      const partner = session('partner');
      const [outlet, organiser] = await runtime.authorities(partner);
      const portal = client(employee, identity);
      const cafeteria = client(employee, food);
      const cafe = client(partner, outlet);
      const host = client(partner, organiser);
      const day = businessDay(Date.now());
      const daily = { type: 'OUTLET_DAILY' as const, day };
      const use = { type: 'TENANT_USAGE' as const, day };
      const team = await signIn('tenant');
      const manager = client(team, (await runtime.authorities(team))[0]);

      await t.test('concurrent first reads materialise one snapshot for the same audience and day', async () => {
        const other = client(partner, outlet);
        const [first, second, third] = await Promise.all([cafe.call('getScopedReport', daily),
          other.call('getScopedReport', daily), cafe.call('getScopedReport', daily)]);
        assert.deepEqual(second, first);
        assert.deepEqual(third, first);
        assert.equal(first.result.type, 'OUTLET_DAILY');
        await assert.rejects(host.call('getScopedReport', daily), { code: 'FORBIDDEN' });
      });

      await t.test('an accepted purchase invalidates the original claim and updates sales and vouchers', async () => {
        await assert.rejects(host.call('getScopedReport', daily), { code: 'FORBIDDEN' });
        await assert.rejects(cafe.call('getScopedReport', use), { code: 'FORBIDDEN' });
        const before = await cafe.call('getScopedReport', daily);
        assert.deepEqual(await cafe.call('getScopedReport', daily), before);
        assert.equal(before.result.type, 'OUTLET_DAILY');
        const selection = { id: outlet.resource, day, snapshotVersion: before.version };
        const initial = await cafe.call('getOutletBenefits', selection);
        await assert.rejects(cafe.call('getOutletBenefits', { ...selection, id: 'other' }), { code: 'FORBIDDEN' });
        const exportId = randomUUID();
        await cafe.call('requestReportExport', { ...daily, exportId, snapshotVersion: before.version }, command());
        const job = await cafe.call('getReportExport', { exportId });
        assert.equal(job.state.status, 'READY');
        await assert.rejects(host.call('getReportExport', { exportId }), { code: 'NOT_FOUND' });
        const { downloadId } = await cafe.call('claimReportDownload', { exportId, expectedVersion: job.version }, command());
        const usage = await manager.call('getScopedReport', use);
        assert.equal(usage.result.type, 'TENANT_USAGE');
        const menu = await cafeteria.call('getOutletMenu', { id: outlet.resource });
        const cart = await cafeteria.call('quoteFoodCart', {
          id: outlet.resource, expectedVersion: menu.version, lines: [{ sku: 'coffee', quantity: 1 }],
        }, command());
        const order = await cafeteria.call('placeFoodOrder', {
          cartId: cart.cartId, expectedVersion: cart.version, fulfilment: { mode: 'PICKUP' },
        }, command());
        assert.equal((await cafeteria.call('getFoodOrder', { id: order.orderId })).status, 'READY');
        await assert.rejects(cafe.call('downloadReportExport', { exportId, downloadId }), { code: 'EXPIRED' });
        await assert.rejects(cafe.call('getReportExport', { exportId }), { code: 'EXPIRED' });
        await assert.rejects(cafe.call('requestReportExport', { ...daily, exportId: randomUUID(),
          snapshotVersion: before.version }, command()), { code: 'VERSION_CONFLICT' });
        await assert.rejects(cafe.call('getOutletBenefits', selection), { code: 'VERSION_CONFLICT' });
        const after = await cafe.call('getScopedReport', daily);
        assert.ok(after.version > before.version);
        assert.deepEqual(after.result, { ...before.result, orders: before.result.orders + 1,
          salesPaise: before.result.salesPaise + cart.grossPaise });
        const benefits = await cafe.call('getOutletBenefits', { ...selection, snapshotVersion: after.version });
        assert.equal(benefits.voucherRedemptions, initial.voucherRedemptions + 1);
        assert.equal(benefits.voucherPaise, initial.voucherPaise + cart.grossPaise);
        const updated = await manager.call('getScopedReport', use);
        assert.deepEqual(updated.result, { ...usage.result, voucherRedemptions: usage.result.voucherRedemptions + 1 });
        const pickup = await cafeteria.call('getFoodPickupCode', { id: order.orderId });
        await cafe.call('redeemFoodPickup', { id: order.orderId, expectedVersion: pickup.version, code: pickup.code }, command());
        await portal.call('submitRating', { kind: 'OUTLET', evidenceId: order.orderId, score: 4 }, command());
        const rated = await cafe.call('getScopedReport', daily);
        assert.deepEqual(rated.result, { ...after.result, ratings: 1, ratingSum: 4 });
        assert.ok(rated.version > after.version);
      });

      await t.test('a newly created event belongs to this organiser and sales follow registrations', async () => {
        const show = await host.call('createCampusEvent', { ...openStudioAt(Date.now()), eventRef: randomUUID() }, command());
        const selection = { type: 'ORGANISER_SALES' as const, itemId: show.id, day };
        await assert.rejects(host.call('getScopedReport', { ...selection, itemId: randomUUID() }), { code: 'FORBIDDEN' });
        await assert.rejects(cafe.call('getScopedReport', selection), { code: 'FORBIDDEN' });
        const before = await host.call('getScopedReport', selection);
        assert.equal(before.result.type, 'ORGANISER_SALES');
        assert.equal(before.result.bookings, 0);
        assert.equal((await host.call('getRatingSummary', { kind: 'EVENT', id: show.id })).count, 0);
        const ticket = await portal.call('registerForEvent', { eventId: show.id, expectedVersion: show.version }, command());
        assert.equal((await portal.call('getEventRegistration', { id: ticket.id })).state, 'CONFIRMED');
        const after = await host.call('getScopedReport', selection);
        assert.deepEqual(after.result, { ...before.result, bookings: 1 });
        assert.ok(after.version > before.version);
        const previous = await host.call('getScopedReport', { ...selection, day: businessDay(Date.now() - dayMs) });
        assert.deepEqual(previous.result, before.result);
      });

      await t.test('usage excludes unconfirmed and imported reservations and stays inside the seven-day window', async () => {
        const before = await manager.call('getScopedReport', use);
        assert.equal(before.result.type, 'TENANT_USAGE');
        assert.equal(before.result.confirmedBookings, 0);
        await assert.rejects(manager.call('getScopedReport', { ...use, day: businessDay(Date.now() - 7 * dayMs) }),
          { code: 'NOT_FOUND' });
        const work = client(employee, tower);
        const slots = await work.call('listBookingSlots', { kind: 'MEETING_ROOM', from: new Date().toISOString() });
        const slot = slots.items.find(item => item.remaining > 0)!;
        await work.call('createBookingHold', { slotId: slot.slotId, bookingId: randomUUID(), expectedVersion: slot.version }, command());
        const after = await manager.call('getScopedReport', use);
        assert.equal(after.result.type, 'TENANT_USAGE');
        assert.equal(after.result.confirmedBookings, 1);
        assert.ok(after.version > before.version);
      });

      await t.test('a parking entry and a confirmed visit contribute once to tenant usage', async () => {
        const before = await manager.call('getScopedReport', use);
        assert.equal(before.result.type, 'TENANT_USAGE');
        const duty = session('parking-valet');
        const parking = client(duty, (await runtime.authorities(duty))[0]);
        await parking.call('openParkingSession', {
          vehicleId: 'vehicle-a', bayId: 'bay-a', mode: 'SELF', proof: { method: 'PLATE', observationId: 'entry-a' },
        }, command());
        const visitor = session('visitor');
        const guest = await runtime.context(visitor);
        assert.ok(guest.visitor);
        const invitation = client(visitor, guest.authorities[0]);
        const reception = session('front-office');
        const [clerk] = await runtime.authorities(reception);
        const desk = client(reception, clerk);
        const pass = await invitation.call('issueCampusCredential', {
          issuanceId: randomUUID(), medium: 'ROTATING_QR',
        }, command());
        const { validationId } = await desk.call('validateCampusPass', {
          readerId: clerk.resource, scanId: randomUUID(), presentationRef: pass.presentationRef,
        }, command());
        const entry = { id: guest.visitor.visitId, memberId: guest.visitor.memberId,
          expectedVersion: guest.visitor.version, validationId };
        const receipt = command();
        const arrival = await desk.call('checkInVisitor', entry, receipt);
        assert.deepEqual(await desk.call('checkInVisitor', entry, receipt), arrival);
        const after = await manager.call('getScopedReport', use);
        assert.deepEqual(after.result, { ...before.result, flexibleBaysUsed: before.result.flexibleBaysUsed + 1,
          visitorArrivals: before.result.visitorArrivals + 1 });
      });

      await t.test('on-duty and finance grants see only their own reconciled totals', async clock => {
        clock.mock.timers.enable({ apis: ['Date'], now: Date.now() + 31_000 });
        const member = await signIn('admin');
        const grants = await runtime.authorities(member);
        const supervisor = client(member, grants.find(a => a.role === 'supervisor')!);
        const finance = client(member, grants.find(a => a.role === 'finance')!);
        const security = { type: 'SECURITY_DAILY' as const, day };
        await assert.rejects(finance.call('getScopedReport', security), { code: 'FORBIDDEN' });
        const before = await supervisor.call('getScopedReport', security);
        assert.equal(before.result.type, 'SECURITY_DAILY');
        await portal.call('createIncident', { signalId: randomUUID() }, command());
        const after = await supervisor.call('getScopedReport', security);
        assert.equal(after.result.type, 'SECURITY_DAILY');
        assert.equal(after.result.incidents, before.result.incidents + 1);
        const ledger = await finance.call('getDailyReconciliation', { businessDay: day });
        const report = await finance.call('getScopedReport', { type: 'FINANCE_DAILY', day });
        assert.equal(report.result.type, 'FINANCE_DAILY');
        assert.equal(report.result.collectionsPaise, ledger.collectedPaise);
        assert.equal(report.result.payoutsPaise, ledger.payoutPaise);
        assert.equal(report.result.refundsPaise, ledger.refundedPaise);
      });

      await t.test('restart keeps an unchanged version and a current export can be downloaded only once', async () => {
        const before = await cafe.call('getScopedReport', daily);
        await runtime.close();
        reopened = pilotPools(db.config);
        runtime = await launch(reopened.pool);
        assert.deepEqual(await cafe.call('getScopedReport', daily), before);
        const exportId = randomUUID();
        await cafe.call('requestReportExport', { ...daily, exportId, snapshotVersion: before.version }, command());
        const job = await cafe.call('getReportExport', { exportId });
        const { downloadId } = await cafe.call('claimReportDownload', { exportId, expectedVersion: job.version }, command());
        const download = { exportId, downloadId };
        const file = await cafe.call('downloadReportExport', download);
        assert.ok(file.csv.includes(day));
        assert.ok(!file.csv.includes(employee.sessionId) && !file.csv.includes(identity.principal));
        await assert.rejects(cafe.call('downloadReportExport', download), { code: 'EXPIRED' });
      });
    } finally {
      await runtime.close();
      await reopened?.close();
    }
  });
});
