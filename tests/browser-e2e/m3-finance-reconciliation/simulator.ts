// Private IPC only. Use authenticated service ports and the restricted writer.
// The browser can neither supply provider outcomes nor manufacture evidence.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { PersistenceOptions } from '../../../packages/service-runtime/src/index.ts';
import { createPostgresService, type Source } from '../../../services/payments-and-finance/src/index.ts';
import { call, day, employment, inSite, key, outlet, privateDb, site, worker } from '../../../tools/headrun/options/commerce/common.ts';
import { testEvidence } from '../../../tools/headrun/options/commerce/funding.ts';
import { simulation } from '../../../tools/headrun/options/commerce/settlement.ts';
import { terms } from '../../../tools/headrun/options/commerce/catalogue.ts';
import { signedCapture } from './provider.ts';

type Database = Pick<PersistenceOptions, 'pool' | 'key'>;
const sessions = new WeakMap<Database['pool'], Map<string, Awaited<ReturnType<typeof signedCapture>>>>();
const processor = worker('payments-worker', site.campus, [
  'payments-and-finance.paymentInstruction', 'payments-and-finance.verifyAttempt', 'payments-and-finance.settleTransfer',
  'payments-and-finance.parkingExit', 'payments-and-finance.escalateParking', 'payments-and-finance.pending',
  'payments-and-finance.runPayouts', 'payments-and-finance.reportDifference', 'payments-and-finance.matchException',
]);
const auditor = worker('finance', site.campus, [
  'payments-and-finance.getReconciliationExceptions', 'payments-and-finance.getDailyReconciliation',
  'payments-and-finance.getPartnerPayouts', 'payments-and-finance.getPartnerTerms',
]);

export async function finance(db: Database, action: string, id: string): Promise<unknown> {
  assert(process.env.NODE_ENV === 'test' && process.env.RMZ_E2E_FIXTURES === '1');
  assert(/^[\w-]{1,128}$/.test(id));
  const approvals = testEvidence(db);
  const verifyEvidence = (scope: typeof site, key: string, subject: string) =>
    inSite(scope) && approvals.subjects.get(subject) === key;
  const service = createPostgresService({ verifyEvidence }, privateDb(db, processor, auditor));
  const inspect = (ref: string) => service.run(processor, 'payments-and-finance.paymentInstruction',
    s => s.paymentInstruction(site, ref));
  const payout = async (payoutId: string) => {
    const list = await call(service, auditor, 'getPartnerPayouts', { id: outlet });
    const entry = list.items.find(p => p.payoutId === payoutId);
    assert(entry && (await inspect(entry.obligationId)).source.accountId === simulation);
    return entry;
  };
  const caseOn = async (businessDay: string, caseId: string) => {
    const list = await call(service, auditor, 'getReconciliationExceptions', { businessDay });
    const entry = list.items.find(p => p.caseId === caseId);
    assert(entry && (await inspect(entry.obligationId)).source.accountId === simulation);
    return entry;
  };
  const prior = Date.now() - day;
  const yesterday = new Date(prior + 19_800_000).toISOString().slice(0, 10);
  function evidence(subject: string) {
    const ref = randomUUID();
    approvals.subjects.set(subject, ref);
    return ref;
  }
  switch (action) {
    case 'sameDayTerms': {
      // A dedicated effective version is needed before the sale. Both the
      // service and the database enforce due_at against real elapsed time.
      const termsOwner = worker('finance', site.campus, ['payments-and-finance.setPartnerTerms']);
      const approved = { ...terms(outlet), expectedVersion: 1, approvalId: id, delayDays: 0,
        effectiveAt: new Date().toISOString() };
      const owner = createPostgresService({
        approveTerms: (scope, input) => inSite(scope) && isDeepStrictEqual(input, approved),
      }, privateDb(db, termsOwner));
      return call(owner, termsOwner, 'setPartnerTerms', approved, key('same-day', id));
    }
    case 'signedCapture': {
      const portal = await signedCapture(await inspect(id));
      const journal = sessions.get(db.pool) ?? new Map();
      journal.set(id, portal);
      sessions.set(db.pool, journal);
      const event = await portal.lookup();
      const confirm = () => service.run(processor, 'payments-and-finance.verifyAttempt', s => s.verifyAttempt(site, event));
      const [verified, repeated] = await Promise.all([confirm(), confirm()]);
      assert.deepEqual(verified, repeated);
      return { status: verified.status, attemptId: event.attemptId, receiptId: verified.receiptId,
        deliveries: portal.paymentCallbacks, queued: portal.queued, checkouts: portal.checkouts };
    }
    case 'signedSettlement': {
      const target = await payout(id);
      const portal = sessions.get(db.pool)?.get(target.obligationId);
      assert(portal && target.heldPaise > 0 && target.instructedPaise === 0);
      const terms = await call(service, auditor, 'getPartnerTerms', { id: outlet, termsId: target.termsId });
      const run = () => service.run(processor, 'payments-and-finance.runPayouts', s => s.runPayouts(site, id));
      const reservations = (await Promise.all([run(), run()])).flat();
      assert.equal(reservations.length, 1);
      const [reservation] = reservations;
      assert.equal(reservation.payoutId, id);
      const { instructionId, amountPaise } = reservation;
      const { callbacks, settlement, providerRef, queued, transfers } =
        await portal.settle(target, terms.version, instructionId, amountPaise);
      const confirm = () => service.run(processor, 'payments-and-finance.settleTransfer', s =>
        s.settleTransfer(site, instructionId, amountPaise, settlement.bankRef, settlement.settlementId, providerRef));
      const [first, replay] = await Promise.all([confirm(), confirm()]);
      assert.deepEqual(first, replay);
      assert.deepEqual(await run(), []);
      return { callbacks, queued, transfers, amountPaise, instructionId, payout: first };
    }
    case 'escalate': {
      const { source, intent } = await inspect(id);
      assert(source.accountId === simulation && source.sourceType === 'PARKING' && intent.status === 'OPEN');
      await service.run(processor, 'payments-and-finance.escalateParking', s => s.escalateParking(site, id));
      return service.run(processor, 'payments-and-finance.pending', s =>
        s.pending(site).recovery.filter(row => row.obligationId === id).map(row => row.action));
    }
    case 'replay': {
      const { source, intent } = await inspect(id);
      const attempt = intent.latestAttempt;
      assert(source.accountId === simulation && attempt?.status === 'CAPTURED');
      const { attemptId, amountPaise } = attempt;
      const result = await service.run(processor, 'payments-and-finance.verifyAttempt', s => s.verifyAttempt(site, {
        obligationId: id, attemptId, amountPaise, currency: 'INR', accountId: simulation,
        status: 'CAPTURED', providerRef: key('pilot-verification', simulation, attemptId),
      }));
      return { status: result.status, attemptId, amountPaise };
    }
    case 'payoutEvidence':
      await payout(id);
      return evidence(id);
    case 'unpaid': {
      // Historical opening balance from the prior IST day. The service creates
      // both the actual obligation and the unpaid exception on physical exit.
      const source: Source = {
        ...site, sourceType: 'PARKING', sourceId: 'ticket-' + id, obligationId: id, grossPaise: 8500,
        payerRole: 'employee', payerId: 'pilot-employee', employmentId: employment, resourceId: 'parking-a',
        methods: ['CARD'], accountId: simulation,
      };
      const mobility = worker('mobility', source.sourceId, ['payments-and-finance.createPaymentIntent']);
      const original = createPostgresService({ clock: () => prior, source: (scope, ref) =>
        inSite(scope) && ref.sourceType === source.sourceType && ref.sourceId === source.sourceId ? source : undefined },
      privateDb(db, mobility, processor));
      await call(original, mobility, 'createPaymentIntent', {
        sourceType: source.sourceType, sourceId: source.sourceId,
      }, key('opening', id));
      await original.run(processor, 'payments-and-finance.parkingExit', s => s.parkingExit(site, source.sourceId, id));
      const rows = await call(service, auditor, 'getReconciliationExceptions', { businessDay: yesterday });
      const item = rows.items.find(c => c.obligationId === id && c.category === 'UNPAID');
      assert(item && item.amountPaise === source.grossPaise);
      return { caseId: item.caseId, day: yesterday, evidenceId: evidence(item.caseId) };
    }
    case 'difference': {
      const { source } = await inspect(id);
      assert(source.accountId === simulation && source.sourceId === 'ticket-' + id);
      const original = createPostgresService({ clock: () => prior }, privateDb(db, processor));
      const item = await original.run(processor, 'payments-and-finance.reportDifference', s =>
        s.reportDifference(site, id, key('bank-gap', id), 100));
      return item.caseId;
    }
    case 'match': {
      assert.equal((await caseOn(yesterday, id)).category, 'UNEXPLAINED');
      const match = evidence(id);
      await service.run(processor, 'payments-and-finance.matchException', s => s.matchException(site, id, match));
      const row = await call(service, auditor, 'getDailyReconciliation', { businessDay: yesterday });
      assert.equal(row.status, 'OPEN');
      assert.equal(row.unexplainedCount, 0);
      assert.equal(row.carriedPaise, 8500);
      assert.equal(row.collectedPaise + row.refundedPaise + row.payoutPaise + row.retainedPaise +
        row.heldPaise + row.taxesPaise + row.feesPaise + row.benefitPaise, 0);
      approvals.days.set(yesterday, row);
      return row;
    }
    default: throw new Error('Unsupported Finance scenario');
  }
}
