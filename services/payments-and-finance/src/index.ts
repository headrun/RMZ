import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import { domain } from '@rmz/contracts/payments-and-finance';
import type { Authority, Output } from '@rmz/contracts';
import { definePostgresService, defineService, type DurableContext, type PersistenceOptions, type Context, type GatewayCall, type Handlers } from '@rmz/service-runtime';
import { bindRecords } from './records.ts';
import { Funding } from './funding.ts';
import { verifyVisitor, visitorTarget } from './visitor.ts';
import {
  actorKey, emptyState, expectVersion, find, key, page, payer, ref, requireCampus, requireState,
  sourceOwner, uid, validId, verifyPartner, type Options, type Scope, type Source, type SourceRef, type State, type Verification,
} from './model.ts';

export type { Options, Scope, Source, Verification } from './model.ts';
export type { VisitorPayment, VisitorPaymentEvidence, VisitorPaymentRequest, Visit } from './visitor.ts';

export function createService(options: Options = {}, db?: DurableContext) {
  const stores = new Map<string, State>();
  // Pin one owner-validated source for this invocation, including the asynchronous local command journal.
  const ownerSnapshot = new AsyncLocalStorage<Source>();

  const trace = db && bindRecords(db, stores, options.clock ?? Date.now);
  // Mutate only a private copy. An error discards the copy before the transaction flush.
  function unit<T>(scope: Scope, work: (engine: Funding) => T) {
    const { tenant, campus } = scope;
    requireState(!db || (tenant === db.actor.tenant && campus === db.actor.campus), 'FORBIDDEN');
    const partition = key(validId(tenant), validId(campus));
    const state = structuredClone(stores.get(partition) ?? emptyState());
    const pinned = ownerSnapshot.getStore();
    const engine = new Funding(state, { tenant, campus }, pinned ? { ...options, source: () => pinned } : options,
      options.clock?.() ?? Date.now());
    const result = structuredClone(work(engine));
    stores.set(partition, state);
    return result;
  }

  // Resolve and pin the resource under the actual authenticated payer. Re-read
  // before the transaction commits so a lost hold cannot start another charge.
  async function checkout<T>(c: Context, target: SourceRef | string, work: () => T) {
    const adapter = options.employeeCheckout;
    const actor = c.authority;
    if (!adapter || actor.role !== 'employee') return work();
    requireState(adapter.active(actor), 'FORBIDDEN');
    const { sourceType, sourceId } = typeof target === 'string'
      ? unit(c, e => e.history(actor, target).source) : target;
    const read = () => adapter.resolve(structuredClone(actor), { sourceType, sourceId });
    const source = await read();
    requireState(source && payer(actor, source) && source.tenant === c.tenant && source.campus === c.campus &&
      source.sourceType === sourceType && source.sourceId === sourceId, 'FORBIDDEN');
    if (c.operationId) db?.beforeCommit(async () => {
      requireState(adapter.active(actor) && isDeepStrictEqual(source, await read()), 'FORBIDDEN');
    });
    return ownerSnapshot.run(source, work);
  }

  function command(ctx: Context, work: (engine: Funding) => [unknown, string]) {
    return unit(ctx, e => {
      const operationId = find(ctx.operationId);
      if (trace) {
        trace.operationId = operationId;
        trace.correlationId = ctx.correlationId;
      }
      const operationKey = actorKey(ctx.authority, operationId);
      const previous = e.s.operations.get(operationKey) ?? [];
      const op = domain.operations[ctx.operation as keyof typeof domain.operations];
      requireState(!previous.some(r => r.permission === op.permission), 'IDEMPOTENCY_CONFLICT');
      const [result, resultId] = work(e);
      const validated = op.output.parse(result);
      previous.push({ originalActor: ctx.authority.principal, operationId,
        ...(ctx.authority.role === 'visitor' && 'obligationId' in validated && { obligationId: validated.obligationId }),
        resource: ctx.authority.resource, permission: op.permission, resultId });
      e.s.operations.set(operationKey, previous);
      return validated;
    });
  }

  const handlers: Handlers<typeof domain> = {
    createPaymentIntent: async (input, c) => checkout(c, input, () => command(c, e => {
      const i = e.open(input, c.authority);
      return [i, i.obligationId];
    })),
    getPaymentIntent: async (input, c) => unit(c, e => e.history(c.authority, input.id).intent),
    getPaymentMethods: async (input, c) => checkout(c, input.id, () => unit(c, e => {
      const b = e.read(c.authority, input.id);
      return { version: b.intent.version, methods: e.methods(b, c.authority) };
    })),
    startPaymentAttempt: async (input, c) => checkout(c, input.id, () => command(c, e => {
      const row = e.start(input, c.authority);
      return [row, row.attempt.attemptId];
    })),
    recordFundingDecision: async (input, c) => command(c, e => [e.decision(input, c.authority), input.id]),
    createRefund: async (input, c) => command(c, e => {
      const b = find(e.s.bills.get(input.obligationId));
      if (!sourceOwner(c.authority, b.source)) requireCampus(c);
      const due = options.refundDue?.(e.scope, input);
      requireState(due !== undefined, 'FORBIDDEN');
      const prior = [...e.s.refunds.values()].find(r => r.obligationId === input.obligationId && r.adjustmentId === input.adjustmentId);
      if (prior) {
        requireState(prior.cashPaise === due);
        return [prior, prior.refundId];
      }
      expectVersion(b.intent, input.expectedVersion);
      requireState(['CONFIRMED', 'COMMITTED', 'PARTIALLY_REVERSED'].includes(b.intent.status));
      const refund = e.reverse(b, input.adjustmentId, due);
      return [refund, refund.refundId];
    }),
    getRefund: async (input, c) => unit(c, e => {
      const refund = find(e.s.refunds.get(input.id));
      if (c.authority.role === 'finance') requireCampus(c);
      else e.history(c.authority, refund.obligationId);
      return refund;
    }),
    listMyPaymentActivity: async (input, c) => unit(c, e => {
      const a = c.authority;
      requireState(a.role === 'employee', 'FORBIDDEN');
      const adapter = options.employeeCheckout;
      requireState(!adapter || adapter.active(a), 'FORBIDDEN');
      const items: Output<'listMyPaymentActivity'>['items'] = [];
      const bills = [...e.s.bills.values()].sort((x, y) => x.openedAt.localeCompare(y.openedAt) ||
        x.intent.obligationId.localeCompare(y.intent.obligationId));
      for (const b of bills) {
        if (!payer(a, b.source) || (input.obligationId && input.obligationId !== b.intent.obligationId)) continue;
        e.history(a, b.intent.obligationId);
        items.push({ kind: 'PAYMENT', payment: b.intent, ...(adapter && { rewards: {
          earned: b.earned, spent: b.committed ? b.points : 0,
          restored: b.committed && !b.reserved ? b.points : 0, reversed: b.reserved ? 0 : b.earned,
          postedAt: b.openedAt,
        } }) });
        for (const refund of e.s.refunds.values()) {
          if (refund.obligationId === b.intent.obligationId) items.push({ kind: 'REFUND', refund });
        }
      }
      return { ...page(items.reverse(), input), ...(adapter && { rewards: {
        availablePoints: Math.max(0, e.balance(a.principal)), paisePerPoint: adapter.paisePerPoint,
        vouchers: e.vouchers(a).slice(0, 100),
      } }) };
    }),
    issueVoucher: async (input, c) => command(c, e => {
      requireCampus(c, 'tenant-admin');
      const voucher = e.issue(input);
      return [voucher, voucher.voucherId];
    }),
    getPaymentBenefits: async (input, c) => checkout(c, input, () => unit(c, e => {
      const s = e.source(input);
      requireState(c.authority.role === 'employee' && payer(c.authority, s), 'FORBIDDEN');
      requireState(!s.outstandingOnly && e.live(s), 'EXPIRED');
      const visible = e.vouchers(c.authority, s);
      const { items, nextCursor } = page(visible, input);
      return { vouchers: items, availablePoints: Math.max(0, e.balance(s.payerId)), nextCursor };
    })),
    setPartnerTerms: async (input, c) => command(c, e => {
      requireCampus(c);
      const t = e.setTerms(input);
      return [t, t.termsId];
    }),
    getPartnerTerms: async (input, c) => unit(c, e => {
      const t = find(e.terms(input.id, input.termsId));
      if (c.authority.role === 'events') {
        requireState(c.authority.resource === input.id && t.partnerKind === 'ORGANISER', 'FORBIDDEN');
      } else verifyPartner(c, input.id, t.partnerKind);
      return t;
    }),
    getPartnerPayouts: async (input, c) => unit(c, e => {
      const t = find(e.terms(input.id));
      verifyPartner(c, input.id, t.partnerKind);
      const rows = [...e.s.bills.values()].flatMap(b => b.payout && b.terms?.partnerId === input.id ? [b.payout] : []);
      return page(rows, input);
    }),
    openPayoutDispute: async (input, c) => command(c, e => {
      const dispute = e.openDispute(input, c);
      return [dispute, dispute.disputeId];
    }),
    resolvePayoutDispute: async (input, c) => command(c, e => {
      requireCampus(c);
      return [e.resolveDispute(input), input.id];
    }),
    getFinanceTrace: async (input, c) => unit(c, e => {
      requireCampus(c);
      const b = find(e.s.bills.get(input.id));
      const { items, nextCursor } = page(b.ledger, input);
      return { obligation: b.intent, entries: items, nextCursor };
    }),
    getDailyReconciliation: async (input, c) => unit(c, e => {
      requireCampus(c);
      return e.report(input.businessDay);
    }),
    getReconciliationExceptions: async (input, c) => unit(c, e => {
      requireCampus(c);
      return page(e.cases(input.businessDay).filter(row => row.status !== 'RESOLVED'), input);
    }),
    documentFinanceException: async (input, c) => command(c, e => {
      requireCampus(c);
      return [e.document(input), input.id];
    }),
    closeReconciliationDay: async (input, c) => command(c, e => {
      requireCampus(c);
      return [e.close(input), input.businessDay];
    }),
    getFinanceOperation: async (input, c) => unit(c, e => {
      const actor = c.authority;
      let records = e.s.operations.get(actorKey(actor, input.id));
      if (!records && actor.role === 'finance' && options.verifySuccessor) {
        requireCampus(c);
        records = [...e.s.operations.values()].flat().filter(r => r.operationId === input.id &&
          r.resource === actor.resource && options.verifySuccessor?.(e.scope, actor, structuredClone(r)));
      }
      requireState(records?.length, 'NOT_FOUND');
      const eligible = records.filter(r => actor.permissions.includes(r.permission));
      requireState(eligible.length, 'FORBIDDEN');
      return eligible.length === 1 ? { status: 'COMMITTED', resultId: eligible[0].resultId } : { status: 'REVIEW' };
    }),
  };

  const service = defineService(domain, handlers);
  async function checkVisitor(call: GatewayCall) {
    const actor = find(call.authority);
    const load = options.visitorSource;
    const snapshot = load && await load(actor, unit(call, e => {
      if (call.operation === 'createPaymentIntent') {
        const input = domain.operations.createPaymentIntent.input.safeParse(call.input);
        requireState(input.success && input.data.sourceType === 'FOOD', 'FORBIDDEN');
        return { sourceType: input.data.sourceType, sourceId: input.data.sourceId };
      }
      requireState(call.operation === 'getFinanceOperation' || call.operation === 'getPaymentIntent' ||
        call.operation === 'getPaymentMethods' || call.operation === 'startPaymentAttempt', 'FORBIDDEN');
      const input = domain.operations[call.operation].input.safeParse(call.input);
      requireState(input.success, 'INVALID_INPUT');
      const id = input.data.id;
      const obligation = call.operation === 'getFinanceOperation'
        ? e.s.operations.get(actorKey(actor, id))?.[0]?.obligationId : id;
      const source = obligation && e.s.bills.get(obligation)?.source;
      requireState(source && payer(actor, source), 'FORBIDDEN');
      return { sourceType: source.sourceType, sourceId: source.sourceId };
    }));
    requireState(!load || snapshot, 'FORBIDDEN');
    const identify = () => unit(call, e => visitorTarget(e, call));
    const target = snapshot ? ownerSnapshot.run(snapshot, identify) : identify();
    const checkSource = async () => {
      const { sourceType, sourceId } = target.source;
      const currentSource = load ? await load(actor, { sourceType, sourceId }) : unit(call, e => e.source(target.source));
      requireState(isDeepStrictEqual(currentSource, target.source), 'FORBIDDEN');
    };
    const current = await verifyVisitor(target, options);
    await checkSource();
    db?.beforeCommit(async () => {
      requireState(isDeepStrictEqual(current, await verifyVisitor(target, options)), 'FORBIDDEN');
      await checkSource();
    });
    return current;
  }
  // Server-only ports for pre-authenticated evidence, reconciliation and scheduled work.
  // Only dispatch is reachable through the gateway. None of these accept raw webhooks.
  return {
    async dispatch(request: GatewayCall) {
      if (request?.authority?.role !== 'visitor') return service.dispatch(request);
      const call = structuredClone(request);
      const snapshot = await checkVisitor(call);
      return ownerSnapshot.run(snapshot, async () => {
        const result = await service.dispatch(call);
        if (call.operation === 'startPaymentAttempt') {
          const original = domain.operations.startPaymentAttempt.output.parse(result);
          const current = unit(call, e => e.read(find(call.authority), original.obligationId).intent);
          requireState(current.latestAttempt?.attemptId === original.attempt.attemptId && current.status === 'PENDING',
            'UNKNOWN_OUTCOME');
        }
        return result;
      });
    },
    async recheckPayment(call: GatewayCall, id: string) {
      const actor = find(call.authority);
      if (actor.role === 'visitor') return ownerSnapshot.run(await checkVisitor(call),
        () => unit(actor, e => e.read(actor, id).intent));
      return checkout({ ...call, authority: actor }, id, () => unit(actor, e => {
        const bill = e.read(actor, id);
        if (call.operation === 'startPaymentAttempt' && bill.source.sourceType === 'EV') {
          // Recover a closed checkout by status. Never return a usable
          // payment handle after the hold or the owner's authority ended.
          const current = e.source(bill.source);
          requireState(!current.outstandingOnly && e.live(current) && e.live(bill.source), 'UNKNOWN_OUTCOME');
        }
        return bill.intent;
      }));
    },
    lookup: (scope: Scope, sourceType: SourceRef['sourceType'], sourceId: string) =>
      unit(scope, e => find(e.s.bills.get(find(e.s.refs.get(ref({ sourceType, sourceId }))))).intent),
    eventEvidence: (scope: Scope, registrationId: string) => unit(scope, e => e.eventEvidence(registrationId)),
    // The verifier receives only the original, committed instruction. Neither
    // account routing nor the pending timestamp comes from a status request.
    paymentInstruction: (scope: Scope, obligationId: string) => unit(scope, e => {
      const { source, intent } = find(e.s.bills.get(obligationId));
      const attempt = intent.latestAttempt;
      return { source, intent, pendingSince: attempt?.status === 'PENDING'
        ? find(e.s.cases.get(attempt.attemptId)).openedAt : undefined,
      refunds: [...e.s.refunds.values()].filter(r => r.obligationId === obligationId && r.status === 'RESERVED') };
    }),
    // A verified worker may flag a funded order with no final POS response.
    // This is a lookup case. It cannot change funding or authorise a refund.
    posReview: (scope: Scope, orderId: string, obligationId: string) => unit(scope, e => {
      const b = find(e.s.bills.get(obligationId));
      requireState(b.source.sourceType === 'FOOD' && b.source.sourceId === orderId, 'FORBIDDEN');
      if (b.intent.status !== 'CONFIRMED') return;
      e.raise(key('pending-pos', obligationId), b, 'PENDING', b.intent.cashDuePaise + b.intent.benefitPaise);
    }),
    verifyAttempt: (scope: Scope, result: Verification) => unit(scope, e => e.verify(result)),
    confirmRefund: (scope: Scope, refundId: string, cashPaise: number, providerRef?: string) => unit(scope, e => {
      const existing = e.s.refundReferences.get(refundId);
      if (providerRef !== undefined) {
        requireState(existing === undefined || existing === providerRef);
        const account = (id: string) => find(e.s.bills.get(find(e.s.refunds.get(id)).obligationId)).source.accountId;
        requireState(existing !== undefined || ![...e.s.refundReferences].some(([id, reference]) =>
          reference === providerRef && account(id) === account(refundId)));
        e.s.refundReferences.set(refundId, validId(providerRef));
      }
      return e.finishRefund(refundId, cashPaise);
    }),
    runPayouts: (scope: Scope, payoutId?: string) => unit(scope, e => e.dueTransfers(payoutId)),
    settleTransfer: (scope: Scope, instructionId: string, amountPaise: number, bankRef: string, settlementId: string, providerRef?: string) =>
      unit(scope, e => e.settleTransfer(instructionId, amountPaise, bankRef, settlementId, providerRef)),
    parkingExit: (scope: Scope, sessionId: string, obligationId: string) => unit(scope, e => {
      const b = find(e.s.bills.get(obligationId));
      requireState(b.source.sourceType === 'PARKING' && b.source.sourceId === sessionId, 'FORBIDDEN');
      e.recoverParking(b);
      b.released = true;
      return b.intent;
    }),
    escalateParking: (scope: Scope, obligationId: string) => unit(scope, e => {
      const b = find(e.s.bills.get(obligationId));
      requireState(b.released && !b.intent.receiptId);
      if (!e.s.recovery.some(r => r.obligationId === obligationId && r.action === 'FINANCE_REVIEW')) {
        e.s.recovery.push({ obligationId, action: 'FINANCE_REVIEW' });
      }
    }),
    deliveryCompleted: (scope: Scope, orderId: string) => unit(scope, e => {
      const b = find(e.s.bills.get(find(e.s.refs.get(ref({ sourceType: 'FOOD', sourceId: orderId })))));
      requireState(b.committed && b.source.requiresDelivery);
      b.delivered = true;
    }),
    bookingConfirmed: (scope: Scope, bookingId: string, obligationId: string) => unit(scope, e => {
      const b = find(e.s.bills.get(obligationId));
      requireState(b.intent.sourceType === 'BOOKING' && b.source.sourceId === bookingId, 'FORBIDDEN');
      if (b.committed || ['REJECTED', 'EXPIRED', 'REVERSING', 'REVERSED'].includes(b.intent.status)) return b.intent;
      // The authenticated commitment event and the source decision converge on one state.
      return e.commit(b);
    }),
    employeeOffboarded: (scope: Scope, principalId: string, employmentId: string) => unit(scope, e => {
      e.s.endedEmployments.add(key(principalId, employmentId));
      for (const b of e.s.bills.values()) {
        if (b.source.payerId !== principalId || b.source.employmentId !== employmentId) continue;
        if (b.intent.status === 'CONFIRMED') e.reverse(b, uid());
        else if (['OPEN', 'PENDING'].includes(b.intent.status)) {
          e.release(b);
          b.intent.status = 'REJECTED';
          b.intent.version++;
        }
      }
    }),
    reportDifference: (scope: Scope, obligationId: string, evidenceId: string, difference: number) =>
      unit(scope, e => e.raise(key('difference', evidenceId), find(e.s.bills.get(obligationId)), 'UNEXPLAINED', difference)),
    matchException: (scope: Scope, caseId: string, evidenceId: string) => unit(scope, e => {
      const [k, item] = find([...e.s.cases].find(([, row]) => row.caseId === caseId));
      requireState(item.category === 'UNEXPLAINED');
      e.evidence(evidenceId, caseId);
      e.s.resolutions.set(caseId, evidenceId);
      e.resolve(k);
    }),
    // In-memory copies for the local outbox relay, never returned to a client.
    pending: (scope: Scope) => unit(scope, e => ({
      events: e.s.events, recovery: e.s.recovery,
      attempts: [...e.s.bills.values()].flatMap(b => b.attempts.filter(a => a.status === 'PENDING').map(a => ({
        obligationId: b.intent.obligationId, attempt: a, accountId: b.source.accountId,
      }))),
      refunds: [...e.s.refunds.values()].filter(r => r.status === 'RESERVED'),
      transfers: [...e.s.transfers.values()].filter(t => !t.bankRef),
    })),
  };
}

type Workers = Omit<ReturnType<typeof createService>, 'dispatch' | 'recheckPayment'>;

export function createPostgresService(options: Options, persistence: PersistenceOptions) {
  const service = definePostgresService(domain, persistence, state => createService(options, state), {
    async checkReplay(instance, call, output) {
      if (call.operation === 'createPaymentIntent' || call.operation === 'startPaymentAttempt') {
        const id = domain.operations[call.operation].output.parse(output).obligationId;
        const current = await instance.recheckPayment(call, id);
        if (call.operation === 'startPaymentAttempt') {
          const original = domain.operations.startPaymentAttempt.output.parse(output);
          requireState(current.latestAttempt?.attemptId === original.attempt.attemptId && current.status === 'PENDING',
            'UNKNOWN_OUTCOME');
        }
      }
    },
  });
  return {
    dispatch: service.dispatch,
    run<T>(actor: Authority, permission: string, work: (worker: Workers) => T | Promise<T>) {
      return service.run(actor, permission, async (instance, state) => {
        const verified = state.actor;
        let active = true;
        // A grant for one trusted operation cannot invoke a different worker or route.
        const worker = new Proxy<Workers>(Object.create(null), {
          get(_target, method: keyof Workers) {
            requireState(typeof method === 'string' && Object.hasOwn(instance, method) &&
              !['dispatch', 'recheckPayment'].includes(method) && permission === domain.name + '.' + method, 'FORBIDDEN');
            return (...args: unknown[]) => {
              requireState(active, 'FORBIDDEN');
              const scopedLookup = method === 'lookup' && sourceOwner(verified, {
                sourceType: args[1] as SourceRef['sourceType'], sourceId: String(args[2]),
              });
              const eventRead = method === 'eventEvidence' && verified.role === 'events' && verified.resource === args[1];
              requireState(eventRead || scopedLookup || (verified.role === 'payments-worker' && verified.resource === verified.campus), 'FORBIDDEN');
              return Reflect.apply(instance[method], instance, args);
            };
          },
        });
        try { return await work(worker); }
        finally { active = false; }
      });
    },
  };
}
