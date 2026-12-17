import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createPaymentSimulator } from '../../packages/connectors/commerce/src/index.ts';
import { envelope, type Authority, type Output } from '../../packages/contracts/index.ts';
import { domain as bookingContract } from '../../packages/contracts/bookings/index.ts';
import { withScope } from '../../packages/db-core/src/index.ts';
import {
  createPostgresService as createBookings, type Allocation, type Grant,
} from '../../services/bookings/src/index.ts';
import {
  createPostgresService as createPayments, type Scope, type Source,
} from '../../services/payments-and-finance/src/index.ts';
import type { withDatabases } from '../postgres/harness.ts';
import { call, valueOf } from './commerce-fixtures.ts';

type Databases = Parameters<Parameters<typeof withDatabases>[1]>[0];
type Intent = Output<'getPaymentIntent'>;
type Topic = 'payment.captured' | 'funding.confirmed' | 'funding.reversed';
export const site = { tenant: 'booking-test', campus: 'north' };
export const tower = { ...site, resource: 'tower-a' };
const court = 'court-badminton';
const laterSlot = 'court-slot-later';
const route = {
  tenantId: site.tenant, campusId: site.campus, environment: 'SIMULATION',
  vendor: 'razorpay', interfaceVersion: 'v1', accountId: 'synthetic-booking-account',
} as const;
const inSite = (s: Scope) => s.tenant === site.tenant && s.campus === site.campus;

export function bookingFixture(db: Databases) {
  const keys = { bookings: randomBytes(32), 'payments-and-finance': randomBytes(32) };
  const grants = new Map<string, Authority>();
  function issue(role: string, resource: string, permissions: string[], principal = role): Authority {
    const actor = { ...site, role, resource, principal, permissions, grantVersion: 1,
      grantId: randomUUID(), sessionId: randomUUID() };
    grants.set(actor.grantId, structuredClone(actor));
    return actor;
  }
  const verify = (a: Authority, permission: string) => isDeepStrictEqual(grants.get(a.grantId), a)
    && a.permissions.includes(permission);
  function checkGrant(a: Grant) {
    const issued = grants.get(a.grantId);
    const active = !!issued && inSite(a) && a.principal === issued.principal && a.resource === issued.resource &&
      a.role === issued.role && a.grantVersion === issued.grantVersion && a.shiftId === issued.shiftId;
    return { active, employmentId: active ? 'job-' + a.principal : undefined };
  }
  const persistence = (name: keyof typeof keys) => ({ pool: db[name].pool, key: keys[name], verify });
  async function restart() {
    for (const name of Object.keys(keys)) {
      const previous = db[name].pool;
      assert.notEqual(await db[name].restart(), previous);
      assert(previous.ended);
    }
  }
  function member(principal: string) {
    return {
      employee: issue('employee', tower.resource, [
        'bookings.getBookingSlot', 'bookings.getBooking', 'bookings.createBookingHold', 'bookings.confirmBooking',
      ], principal),
      payer: issue('employee', court, [
        'payments-and-finance.createPaymentIntent', 'payments-and-finance.startPaymentAttempt',
        'payments-and-finance.getPaymentIntent', 'payments-and-finance.getPaymentBenefits', 'payments-and-finance.getRefund',
      ], principal),
    };
  }
  const first = member('employee-a');
  const next = member('employee-b');
  const admin = issue('tenant-admin', site.campus, ['payments-and-finance.issueVoucher']);
  const inventory = issue('booking-inventory', tower.resource, ['bookings.inventory']);
  const recovery = issue('booking-recovery', tower.resource, ['bookings.recovery']);
  const relay = issue('outbox-publisher', tower.resource, ['events.publish']);
  const publisher = issue('outbox-publisher', site.campus, ['payments-and-finance.publishFunding']);
  const finance = issue('finance', site.campus, ['payments-and-finance.getFinanceTrace']);
  const processor = issue('payments-worker', site.campus, [
    'payments-and-finance.verifyAttempt', 'payments-and-finance.pending', 'payments-and-finance.confirmRefund',
    'payments-and-finance.bookingConfirmed',
  ]);
  const connector = issue('payments-and-finance', route.accountId, [
    'payments-and-finance.startCheckout', 'payments-and-finance.verifyReturn', 'payments-and-finance.lookupPayment',
    'payments-and-finance.submitInstruction', 'payments-and-finance.lookupInstruction',
  ]);

  // The only long-lived state outside PostgreSQL is the identity fixture, key material and simulated rail.
  // Each invocation binds the current pool and resolves the synchronous service ports from fresh reads.
  function bookings(holdMs?: number, evidence?: { principal: string; intent: Intent }) {
    return createBookings({ holdMs, checkGrant, lookupFunding: ref =>
      inSite(ref) && ref.resource === tower.resource && ref.principal === evidence?.principal &&
      ref.sourceId === evidence.intent.sourceId ? evidence.intent : undefined }, persistence('bookings'));
  }
  function payments(source?: Source) {
    return createPayments({
      source: (scope, ref) => inSite(scope) && ref.sourceType === 'BOOKING' && ref.sourceId === source?.sourceId
        ? source : undefined,
      approveVoucher: (scope, v) => inSite(scope) && v.useFor === 'BOOKING' && v.resourceId === court &&
        v.beneficiaryId === first.employee.principal && v.scheduleId === 'court-hours' ? 'REIMBURSED' : undefined,
      onSchedule: (scope, id) => inSite(scope) && id === 'court-hours',
      checkoutHandle: (scope, _id, attempt) => inSite(scope) ? 'demo-' + attempt.attemptId : undefined,
    }, persistence('payments-and-finance'));
  }
  const pending = () => payments().run(processor, 'payments-and-finance.pending', s => s.pending(site));
  const decisions = () => bookings().run(recovery, 'bookings.recovery', s => s.pendingDecisions(tower));
  const slot = () => call(bookings(), first.employee, 'getBookingSlot', { id: 'court-slot' });
  async function prepare() {
    const now = Date.now();
    const at = (ms: number) => new Date(now + ms).toISOString();
    const allocation: Allocation = {
      ...tower, quota: 1, capacity: 1, firstUnit: 1, evidenceId: 'pilot-block', verifiedUntil: at(9_000_000),
      allocation: 'DEDICATED', blockedInLegacy: true, slot: {
        slotId: 'court-slot', resourceId: court, kind: 'COURT', label: 'Synthetic badminton court',
        startsAt: at(3_600_000), endsAt: at(7_200_000), availability: 'PUBLISHED', pricePaise: 20_000, version: 1,
      },
    };
    // A separate time on the same court allows an eligibility check after the
    // first hold expires, without changing capacity for the contested hour.
    const later: Allocation = { ...allocation, evidenceId: 'later-block', slot: {
      ...allocation.slot, slotId: laterSlot, startsAt: at(7_200_000), endsAt: at(8_100_000),
    } };
    await bookings().run(inventory, 'bookings.inventory', s => s.installInventory([allocation, later]));
    return call(payments(), admin, 'issueVoucher', {
      beneficiaryId: first.employee.principal, resourceId: court, useFor: 'BOOKING', maxUses: 1,
      issuanceId: randomUUID(), validFrom: at(-60_000), expiresAt: at(8_000_000), scheduleId: 'court-hours',
      benefit: { kind: 'DISCOUNT', basisPoints: 2000 },
    });
  }
  async function fundingEvents(topic: Topic, obligationId: string) {
    assert(verify(publisher, 'payments-and-finance.publishFunding'));
    return withScope(db['payments-and-finance'].pool, publisher, async client => {
      const rows = await client.query(`SELECT envelope FROM outbox_events
        WHERE event_type=$1 AND envelope->>'subject'=$2`, [topic, obligationId]);
      return rows.rows.map(row => {
        const event = envelope.parse(row.envelope);
        assert.equal(event.tenantid, site.tenant);
        assert.equal(event.campusid, site.campus);
        assert.equal(event.source, '/services/payments-and-finance');
        assert.equal(event.type, topic);
        return event;
      });
    });
  }
  async function confirmedBooking() {
    const events = await bookings().run(relay, 'events.publish', s => s.outbox(tower));
    assert.equal(events.length, 1);
    const event = envelope.parse(events[0]);
    assert.equal(event.type, 'booking.confirmed');
    assert.equal(event.source, '/services/bookings');
    assert.equal(event.tenantid, site.tenant);
    assert.equal(event.campusid, site.campus);
    const data = bookingContract.emits['booking.confirmed'].parse(event.data);
    assert.equal(event.subject, data.bookingId);
    return data;
  }

  async function hold(person: ReturnType<typeof member>, slotId: string, holdMs?: number) {
    const { employee, payer } = person;
    const available = await call(bookings(), employee, 'getBookingSlot', { id: slotId });
    const held = await call(bookings(holdMs), employee, 'createBookingHold', {
      slotId: available.slotId, bookingId: randomUUID(), expectedVersion: available.version,
    });
    const { bookingId } = held;
    const ref = { sourceType: 'BOOKING' as const, sourceId: bookingId };
    const booking = async () => (await call(bookings(), employee, 'getBooking', { id: bookingId })).booking;
    async function sourceFor() {
      const row = await booking();
      assert(row.owner === 'PLATFORM' && row.resourceId === payer.resource && employee.principal === payer.principal);
      const source: Source = {
        ...site, ...ref, payerId: payer.principal, payerRole: 'employee', resourceId: row.resourceId,
        employmentId: checkGrant(employee).employmentId, grossPaise: row.pricePaise, accountId: route.accountId,
        // Closed status responses omit the original deadline. The verified hold receipt retains it.
        methods: ['UPI'], expiresAt: row.state === 'HELD' ? row.expiresAt : held.expiresAt,
      };
      return payments(source);
    }
    const vouchers = async () => (await call(await sourceFor(), payer, 'getPaymentBenefits', ref)).vouchers;
    return { held, bookingId, ref, booking, sourceFor, vouchers };
  }

  async function checkout(person: ReturnType<typeof member>, voucherId?: string, holdMs?: number) {
    const { employee, payer } = person;
    const { held, bookingId, ref, booking, sourceFor, vouchers } = await hold(person, 'court-slot', holdMs);
    const owner = issue('bookings', bookingId, [
      'payments-and-finance.lookup', 'payments-and-finance.recordFundingDecision',
    ]);
    const intent = await call(await sourceFor(), payer, 'createPaymentIntent', { ...ref, voucherId });
    const { obligationId } = intent;
    const started = await call(await sourceFor(), payer, 'startPaymentAttempt', {
      id: obligationId, expectedVersion: intent.version, method: 'UPI',
    });
    const attempt = { route, obligationId, attemptId: started.attempt.attemptId };
    const payment = async () => call(await sourceFor(), payer, 'getPaymentIntent', { id: obligationId });
    async function funded() {
      const bill = await payments().run(owner, 'payments-and-finance.lookup', s => s.lookup(site, 'BOOKING', bookingId));
      assert.deepEqual(bill, await payment());
      return bookings(undefined, { principal: employee.principal, intent: bill });
    }
    const reconcile = async () => (await funded()).run(recovery, 'bookings.recovery',
      s => s.reconcileBooking(tower, bookingId));
    async function deliver(type: 'funding.confirmed' | 'funding.reversed') {
      const rows = await fundingEvents(type, obligationId);
      assert.equal(rows.length, 1);
      const [event] = rows;
      await (await funded()).run(recovery, 'bookings.recovery', s => s.onFunding(tower, {
        type, eventId: event.id, correlationId: event.correlationid, data: event.data,
      }));
      return event;
    }
    const gateway = createPaymentSimulator({
      route, seed: 'court-' + bookingId, now: Date.now,
      policy: { methods: [{ method: 'UPI', flow: 'REDIRECT', minimumPaise: 100 }],
        partialRefund: false, refundAfterPayout: false, transferReversal: false, disputes: 'SEPARATE_INSTRUCTIONS' },
      authorize: async ({ authority }, request) => {
        if (!verify(authority, 'payments-and-finance.' + request.operation) ||
          !('attemptId' in request.input) || request.input.attemptId !== attempt.attemptId ||
          request.input.obligationId !== obligationId) return false;
        if (request.operation === 'startCheckout') {
          const { source, amountPaise, method } = request.input;
          return source.sourceType === 'BOOKING' && source.sourceId === bookingId &&
            amountPaise === intent.cashDuePaise && method === started.attempt.method;
        }
        if (request.operation === 'lookupPayment') return true;
        const { refunds } = await pending();
        const input = request.input;
        return refunds.some(r => r.obligationId === obligationId && r.refundId === input.instructionId &&
          (!('kind' in input) || (input.kind === 'REFUND' && input.approvalId === r.adjustmentId &&
            input.reversalId === r.refundId && input.amountPaise === r.cashPaise)));
      },
    });
    const context = () => ({ authority: connector, operationId: randomUUID(), correlationId: randomUUID() });
    const launch = valueOf(await gateway.startCheckout(context(), {
      ...attempt, source: ref, method: 'UPI', channel: 'EMPLOYEE', currency: 'INR', amountPaise: started.attempt.amountPaise,
    }));
    assert('flow' in launch && launch.flow === 'REDIRECT');
    async function capture() {
      gateway.admin.observe(attempt.attemptId, 'CAPTURED');
      const proof = valueOf(await gateway.verifyReturn(context(), attempt, gateway.admin.checkoutReturn(attempt.attemptId)));
      assert(proof.status === 'CAPTURED');
      const verifyCapture = () => payments().run(processor, 'payments-and-finance.verifyAttempt', s =>
        s.verifyAttempt(site, { obligationId, attemptId: proof.attemptId, accountId: proof.route.accountId,
          providerRef: proof.providerPaymentId, amountPaise: proof.amountPaise, currency: proof.currency, status: proof.status }));
      const receipt = await verifyCapture();
      return { captureId: proof.providerPaymentId, verifyCapture, receipt };
    }
    return { held, bookingId, owner, intent, obligationId, booking, sourceFor, payment, vouchers, reconcile,
      deliver, gateway, context, attempt, capture };
  }
  return { first, next, recovery, finance, processor, prepare, restart, bookings, payments, checkout,
    nextHold: () => hold(first, laterSlot), pending, decisions, slot, fundingEvents, confirmedBooking };
}
