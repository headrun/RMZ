import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { envelope, type Authority, type Output } from '../../packages/contracts/index.ts';
import { withRecords, withScope } from '../../packages/db-core/src/index.ts';
import { createPostgresService as createMobility, type Inventory } from '../../services/mobility/src/index.ts';
import {
  createPostgresService as createPayments, type Scope, type Source, type Verification,
} from '../../services/payments-and-finance/src/index.ts';
import type { withDatabases } from '../postgres/harness.ts';
import { call } from './commerce-fixtures.ts';

const services = ['mobility', 'payments-and-finance'] as const;
type Domain = typeof services[number];
type Databases = Parameters<Parameters<typeof withDatabases>[1]>[0];
export const fee = 4000;
export const exitDay = '2028-02-01';
export const paymentDay = '2028-02-02';
export const evidenceId = 'synthetic-tag-decline';
export function totals(collectedPaise: number, carriedPaise: number) {
  return { collectedPaise, carriedPaise, retainedPaise: collectedPaise, benefitPaise: 0, refundedPaise: 0,
    payoutPaise: 0, feesPaise: 0, taxesPaise: 0, heldPaise: 0, unexplainedCount: 0 };
}

// The two runtime roles connect to separate private clusters. Only synthetic grants, configuration,
// external verification evidence and the encryption keys survive replacement of both service objects.
export function parkingFixture(db: Databases, campus: string, settlementDay: string) {
  const area = { tenant: 'tenant-a', campus };
  const site = { ...area, resource: 'lot-a' };
  const accountId = 'synthetic-parking-' + campus;
  const keys = { mobility: randomBytes(32), 'payments-and-finance': randomBytes(32) };
  let now = Date.parse(exitDay + 'T11:00:00+05:30');
  const inArea = (scope: Scope) => scope.tenant === area.tenant && scope.campus === area.campus;
  const grants = new Map<string, Authority>();
  function issue(role: string, resource: string, permissions: string[], principal = role, scope = area) {
    const actor: Authority = { ...scope, principal, role, resource, permissions,
      grantId: randomUUID(), sessionId: randomUUID(), grantVersion: 1,
      ...(role === 'parking' && { shiftId: randomUUID() }) };
    grants.set(actor.grantId, structuredClone(actor));
    return actor;
  }
  const current = (actor: Authority) => isDeepStrictEqual(actor, grants.get(actor.grantId));
  const verify = (actor: Authority, permission: string) => current(actor) && actor.permissions.includes(permission);
  const staff = issue('parking', site.resource, [
    'mobility.openParkingSession', 'mobility.requestParkingExit', 'mobility.releaseParking',
    'mobility.getParkingAvailability', 'mobility.getMobilityOperation',
  ]);
  const employee = issue('employee', site.resource, [
    'mobility.getParkingSession', 'payments-and-finance.getPaymentIntent',
    'payments-and-finance.getPaymentMethods', 'payments-and-finance.startPaymentAttempt',
  ], 'owner-a');
  const finance = issue('finance', area.campus, [
    'payments-and-finance.getFinanceTrace', 'payments-and-finance.getDailyReconciliation',
    'payments-and-finance.getReconciliationExceptions', 'payments-and-finance.documentFinanceException',
    'payments-and-finance.closeReconciliationDay',
  ]);
  const worker = issue('mobility-worker', site.resource, ['mobility.worker']);
  const processor = issue('payments-worker', area.campus, [
    'payments-and-finance.pending', 'payments-and-finance.verifyAttempt',
    'payments-and-finance.parkingExit', 'payments-and-finance.escalateParking',
  ]);
  const exitPublisher = issue('outbox-publisher', site.resource, ['mobility.publishExit']);
  const fundingPublisher = issue('outbox-publisher', area.campus, ['payments-and-finance.publishFunding']);
  const inventory: Inventory = {
    ...site, evQuota: 1, evSlots: [],
    bays: [{ id: 'b1', level: 'B', pool: 'FLEXIBLE', version: 1 }],
    vehicles: [{ id: 'car1', owner: employee.principal, payer: 'EMPLOYEE', version: 1,
      plateHint: '••47', identityHint: 'badge' }],
  };
  const persistence = (name: Domain) => ({ pool: db[name].pool, key: keys[name], verify });
  let mobility: ReturnType<typeof createMobility>;
  let payments: ReturnType<typeof createPayments>;
  let source: Source | undefined;
  let documentedCase: string | undefined;
  function build(seed: boolean) {
    source = undefined;
    mobility = createMobility({
      inventory: seed ? [inventory] : [], now: () => now, current,
      eligible: (scope, id) => inArea(scope) && scope.resource === site.resource && id === 'car1',
      quote: () => ({ feePaise: fee, benefitPaise: 0 }),
      identify(scope, proof) {
        if (!inArea(scope) || scope.resource !== site.resource) return;
        const entry = proof.method === 'CAMPUS_PASS' && proof.validationId === 'in-car1';
        const exit = proof.method === 'FASTAG' && proof.observationId === 'out-car1';
        if (entry || exit) return { vehicleId: 'car1', passageId: entry ? 'in-car1' : 'out-car1',
          direction: entry ? 'IN' : 'OUT', expiresAt: new Date(now + 60000).toISOString() };
      },
    }, persistence('mobility'));
    payments = createPayments({
      clock: () => now,
      source: (scope, ref) => inArea(scope) && ref.sourceType === 'PARKING' && source?.sourceId === ref.sourceId
        ? source : undefined,
      checkoutHandle: (scope, id, attempt) => inArea(scope) && source?.obligationId === id && attempt.method === 'UPI'
        ? 'synthetic-' + attempt.attemptId : undefined,
      verifyEvidence: (scope, evidence, id) => inArea(scope) && evidence === evidenceId && id === documentedCase,
      verifyDay(scope, report) {
        const { businessDay, status, version: _version, ...amounts } = report;
        return inArea(scope) && status === 'OPEN' && (
          (businessDay === exitDay && businessDay < settlementDay && isDeepStrictEqual(amounts, totals(0, fee))) ||
          (businessDay === settlementDay && isDeepStrictEqual(amounts, totals(fee, 0))));
      },
    }, persistence('payments-and-finance'));
  }
  build(true);
  const work = () => mobility.run(worker, 'mobility.worker', service => service.work(site));
  const pending = () => payments.run(processor, 'payments-and-finance.pending', service => service.pending(area));
  const session = (id: string) => call(mobility, employee, 'getParkingSession', { id });

  // Rebuild the synchronous Finance source from a fresh owner-authorized Mobility read and
  // matching private collection instruction. No payer, price or obligation is supplied by checkout.
  async function project(id: string) {
    const ticket = await session(id);
    const { settlement } = ticket;
    assert.equal(ticket.payer, 'EMPLOYEE');
    if (settlement.state === 'UNPRICED') throw new Error('Missing exit tariff');
    const { obligationId, cashPaise, feePaise, benefitPaise } = settlement;
    assert.equal(benefitPaise, 0);
    assert.equal(feePaise, cashPaise);
    assert.deepEqual((await work()).filter(item => item.type === 'collect'), [
      { type: 'collect', sourceId: id, obligationId, cashPaise },
    ]);
    source = { ...area, sourceType: 'PARKING', sourceId: id, obligationId,
      payerId: employee.principal, payerRole: 'employee', resourceId: site.resource, grossPaise: feePaise,
      accountId, methods: ['FASTAG', 'UPI'] };
  }
  async function restart(id: string) {
    for (const name of services) {
      const previous = db[name].pool;
      assert.notEqual(await db[name].restart(), previous);
      assert(previous.ended);
    }
    build(false);
    await project(id);
  }
  async function outbox(name: Domain, topic: string) {
    const publisher = name === 'mobility' ? exitPublisher : fundingPublisher;
    assert(verify(publisher, name === 'mobility' ? 'mobility.publishExit' : 'payments-and-finance.publishFunding'));
    return withScope(db[name].pool, publisher, async client => {
      const result = await client.query<{ envelope: unknown }>(
        'SELECT envelope FROM outbox_events WHERE event_type = $1', [topic]);
      return result.rows.map(row => {
        const event = envelope.parse(row.envelope);
        assert.equal(event.source, '/services/' + name);
        assert.equal(event.type, topic);
        assert.equal(event.tenantid, area.tenant);
        assert.equal(event.campusid, area.campus);
        return event;
      });
    });
  }
  async function event(name: Domain, topic: string, subject: string) {
    const events = await outbox(name, topic);
    assert.equal(events.length, 1);
    assert.equal(events[0].subject, subject);
    return events[0];
  }
  async function verifyResult(result: Verification) {
    return payments.run(processor, 'payments-and-finance.verifyAttempt', service => service.verifyAttempt(area, result));
  }
  async function observation(started: Output<'startPaymentAttempt'>, status: Verification['status']): Promise<Verification> {
    const { obligationId, attempt } = started;
    const { attempts } = await pending();
    assert.deepEqual(attempts, [{ accountId, obligationId, attempt }]);
    return { accountId, obligationId, attemptId: attempt.attemptId, amountPaise: attempt.amountPaise, status,
      currency: 'INR', providerRef: 'synthetic-' + attempt.attemptId };
  }
  async function journal(id: string) {
    assert(verify(finance, 'payments-and-finance.getFinanceTrace'));
    return withRecords(db['payments-and-finance'].pool, finance, 'payments-and-finance', keys['payments-and-finance'],
      async ({ client }) => (await client.query(`
        SELECT debit_account, credit_account, amount_paise::int AS paise, reference_id
          FROM finance_entries WHERE obligation_id = $1 ORDER BY credit_account`, [id])).rows);
  }
  return {
    get mobility() { return mobility; }, get payments() { return payments; },
    issue, staff, employee, finance, worker, processor, area, site, project, restart, session, work,
    pending, outbox, event, observation, verifyResult, journal,
    moveTo(instant: string) { now = Date.parse(instant); },
    authorizeEvidence(id: string) { documentedCase = id; },
  };
}
