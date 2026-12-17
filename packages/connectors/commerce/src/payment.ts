import type { z } from 'zod';
import { payments } from '../../../../specs/integrations/commerce/contract.ts';
import type { PaymentProvider } from '../../../../specs/integrations/commerce/contract.ts';
import { boundary, journal, key, requireThat, reserve, same, unknownOutcome } from './boundary.ts';
import type { Settings, Transport } from './boundary.ts';

type Charge = z.infer<typeof payments.startCheckout.input>;
type Launch = z.infer<typeof payments.startCheckout.output>;
type Payment = z.infer<typeof payments.lookupPayment.output>;
type AttemptKey = z.infer<typeof payments.lookupPayment.input>;
type Command = z.infer<typeof payments.submitInstruction.input>;
type Result = z.infer<typeof payments.lookupInstruction.output>;
type Adjustment = { command: Command; result: Result };
type Attempt = {
  charge: Charge;
  launch: Launch;
  payment: Payment;
  instructions: Map<string, Adjustment>;
};
export function paymentJournal() {
  return {
    ...journal(),
    attempts: new Map<string, Attempt>(),
    obligations: new Map<string, string>(),
    sources: new Map<string, string>(),
    references: new Map<string, string>(),
    instructions: new Map<string, string>(),
  };
}
type Ledger = ReturnType<typeof paymentJournal>;
export interface PaymentTransport extends Transport<typeof payments> {
  // Verify the signed checkout return against the server's order ID. Never trust client status.
  authenticateReturn(providerOrderId: string, body: Uint8Array): Promise<string | null>;
}
export type PaymentSettings = Settings<typeof payments, Ledger> & { transport: PaymentTransport };

function validateInstruction(attempt: Attempt, command: Command, policy: PaymentSettings['policy'], time: number) {
  const payment = attempt.payment;
  requireThat(payment.status === 'CAPTURED');
  const items = [...attempt.instructions.values()];
  const prior = items.filter(i => i.result.status !== 'FAILED');
  requireThat(items.every(i => i.command.captureId === command.captureId));
  // A lost acknowledgement consumes capacity until the exact instruction is resolved.
  requireThat(!prior.some(i => ['UNKNOWN', 'PENDING'].includes(i.result.status)), 'UNKNOWN_OUTCOME');
  const total = (kind: Command['kind']) => prior.reduce((sum, i) =>
    sum + (i.command.kind === kind ? i.command.amountPaise : 0), 0);
  const refunded = total('REFUND');
  // Unexpected provider-side refunds and stale reads need reconciliation before moving money.
  requireThat(payment.refundedPaise === refunded);
  const committed = total('PAYOUT') + total('HOLD') - total('REVERSE_TRANSFER');
  const available = payment.amountPaise - refunded - committed;
  const { amountPaise: amount } = command;
  if (command.kind === 'REFUND') {
    requireThat(amount <= available && (policy.partialRefund || amount === payment.amountPaise)
      && (!total('PAYOUT') || policy.refundAfterPayout)
      && !prior.some(i => i.command.kind === 'REFUND' && i.command.reversalId === command.reversalId));
  } else if (command.kind === 'REVERSE_TRANSFER') {
    const original = attempt.instructions.get(command.transferInstructionId);
    requireThat(policy.transferReversal && original?.command.kind === 'PAYOUT' && original.result.status === 'PROCESSED');
    const reversed = prior.reduce((sum, i) => sum + (i.command.kind === 'REVERSE_TRANSFER'
      && i.command.transferInstructionId === command.transferInstructionId ? i.command.amountPaise : 0), 0);
    requireThat(amount <= original.command.amountPaise - reversed
      && !prior.some(i => i.command.kind === 'REVERSE_TRANSFER' && i.command.reversalId === command.reversalId));
  } else if (command.kind === 'RELEASE') {
    const original = attempt.instructions.get(command.holdInstructionId);
    requireThat(original?.command.kind === 'HOLD' && original.result.status === 'ON_HOLD'
      && original.command.disputeId === command.disputeId && original.command.amountPaise === amount
      && !prior.some(i => i.command.kind === 'RELEASE' && i.command.holdInstructionId === command.holdInstructionId));
  } else {
    const { payee } = command;
    const { source } = attempt.charge;
    requireThat(payee.kind === 'OUTLET'
      ? source.sourceType === 'FOOD' && source.outletId === payee.outletId
      : source.sourceType === 'EVENT' && source.organiserId === payee.organiserId, 'FORBIDDEN');
    requireThat(amount <= available && Date.parse(command.dueAt) <= time);
    requireThat(prior.every(({ command: c }) => (c.kind !== 'PAYOUT' && c.kind !== 'HOLD')
      || (c.payoutId === command.payoutId && c.termsId === command.termsId && c.termsVersion === command.termsVersion)));
    if (command.kind === 'HOLD') {
      // Existing-transfer modification needs distinct, proven accounting semantics.
      requireThat(!command.transferInstructionId && policy.disputes === 'SEPARATE_INSTRUCTIONS'
        && !prior.some(i => i.command.kind === 'HOLD' && i.command.disputeId === command.disputeId));
    } else {
      requireThat(!prior.some(i => i.command.kind === 'PAYOUT'));
    }
  }
}

export function createPaymentAdapter(options: PaymentSettings): PaymentProvider {
  return paymentAdapter(options, false);
}

export function paymentAdapter(options: PaymentSettings, simulation: boolean): PaymentProvider {
  const { repository, now, transport } = options;
  requireThat(typeof transport?.authenticateReturn === 'function'
    && options.policy?.disputes !== 'PARTIAL_HOLD', 'INVALID_INPUT');
  const b = boundary(payments, options, 'payments-and-finance', simulation, (state, ref): string | undefined => {
    const index = state.references.get(key(b.merchant, 'order', ref));
    return index && same(state.attempts.get(index)?.charge.route, b.route) ? index : undefined;
  });
  const index = (a: AttemptKey) => key(b.scope, a.attemptId);
  const load = (state: Ledger, a: AttemptKey) => {
    const row = state.attempts.get(index(a));
    requireThat(row && row.charge.obligationId === a.obligationId && same(row.charge.route, a.route), 'NOT_FOUND');
    return row;
  };
  function bind(state: Ledger, kind: string, ref: string, owner: string) {
    const k = key(b.merchant, kind, ref);
    requireThat(!state.references.has(k) || state.references.get(k) === owner);
    state.references.set(k, owner);
  }
  function checkOrder(attempt: Attempt, providerOrderId: string) {
    requireThat(!('providerOrderId' in attempt.launch) || providerOrderId === attempt.launch.providerOrderId);
    requireThat(attempt.payment.status === 'UNKNOWN' || providerOrderId === attempt.payment.providerOrderId);
  }
  const startCheckout = b.operation('startCheckout', async (charge, ctx, check) => {
    const method = b.policy.methods.find(m => m.method === charge.method);
    requireThat(method && charge.amountPaise >= method.minimumPaise, 'INVALID_INPUT');
    const replay = await repository.atomic(state => {
      reserve(state, ctx, 'startCheckout', charge);
      const existing = state.attempts.get(index(charge));
      if (existing) {
        requireThat(same(existing.charge, charge), 'IDEMPOTENCY_CONFLICT');
        requireThat(!['CAPTURED', 'DECLINED'].includes(existing.payment.status));
        requireThat(!('expiresAt' in existing.launch) || Date.parse(existing.launch.expiresAt) > now(), 'EXPIRED');
        return existing.launch;
      }
      const obligation = key(b.scope, charge.obligationId);
      const source = key(b.scope, charge.source.sourceType, charge.source.sourceId);
      requireThat(!state.sources.has(source) || state.sources.get(source) === obligation);
      const prior = state.obligations.get(obligation);
      if (prior) {
        const previous = state.attempts.get(prior);
        requireThat(previous?.payment.status === 'DECLINED' && same(previous.charge.source, charge.source)
          && previous.charge.amountPaise === charge.amountPaise);
      }
      state.obligations.set(obligation, index(charge));
      state.sources.set(source, obligation);
      state.attempts.set(index(charge), {
        charge, payment: unknownOutcome, launch: unknownOutcome, instructions: new Map(),
      });
    });
    if (replay) return replay;
    await check();
    try {
      const value = await b.send('startCheckout', charge);
      if (!('providerOrderId' in value)) return unknownOutcome;
      requireThat(same(value.route, charge.route) && value.attemptId === charge.attemptId
        && value.obligationId === charge.obligationId && value.flow === method.flow && Date.parse(value.expiresAt) > now());
      return await repository.atomic(state => {
        const row = load(state, charge);
        checkOrder(row, value.providerOrderId);
        bind(state, 'order', value.providerOrderId, index(charge));
        row.launch = value;
        return value;
      });
    } catch { return unknownOutcome; }
  });

  async function lookupPayment(a: AttemptKey, body?: Uint8Array) {
    const order = await repository.atomic(state => {
      const row = load(state, a);
      if ('providerOrderId' in row.launch) return row.launch.providerOrderId;
      if (row.payment.status !== 'UNKNOWN') return row.payment.providerOrderId;
    });
    let asserted: string | null = null;
    if (body) {
      requireThat(order && body.length && body.length <= 65536, 'INVALID_INPUT');
      asserted = await transport.authenticateReturn(order, body);
      requireThat(asserted, 'FORBIDDEN');
    }
    const value = await b.send('lookupPayment', a);
    if (value.status === 'UNKNOWN') return value;
    requireThat(same(value.route, a.route) && value.obligationId === a.obligationId && value.attemptId === a.attemptId);
    return repository.atomic(state => {
      const row = load(state, a);
      const prior = row.payment;
      checkOrder(row, value.providerOrderId);
      if (value.status === 'CAPTURED') {
        requireThat(value.amountPaise === row.charge.amountPaise && (!asserted || asserted === value.providerPaymentId));
        const refunds = [...row.instructions.values()].filter(item => item.command.kind === 'REFUND');
        const processed = refunds.reduce((sum, item) =>
          sum + (item.result.status === 'PROCESSED' ? item.command.amountPaise : 0), 0);
        requireThat(value.refundedPaise >= processed);
        bind(state, 'payment', value.providerPaymentId, index(a));
      }
      if (prior.status === 'CAPTURED') {
        requireThat(value.status === 'CAPTURED' && value.providerPaymentId === prior.providerPaymentId
          && value.refundedPaise >= prior.refundedPaise);
      }
      requireThat(prior.status !== 'DECLINED' || value.status === 'DECLINED');
      bind(state, 'order', value.providerOrderId, index(a));
      row.payment = value;
      return value;
    });
  }

  async function reconcile(a: z.infer<typeof payments.lookupInstruction.input>, value: Result) {
    if (value.status === 'UNKNOWN') return value;
    requireThat(same(value.route, a.route) && value.obligationId === a.obligationId && value.attemptId === a.attemptId
      && value.captureId === a.captureId && value.instructionId === a.instructionId);
    return repository.atomic(state => {
      const action = load(state, a).instructions.get(a.instructionId);
      requireThat(action && action.command.amountPaise === value.amountPaise);
      const prior = action.result;
      requireThat(prior.status === 'UNKNOWN' || (prior.providerRef === value.providerRef
        && (prior.status === 'PENDING' || prior.status === value.status)));
      if (value.status !== 'FAILED' && value.status !== 'PENDING') {
        const kind = action.command.kind;
        requireThat(value.status === (kind === 'HOLD' ? 'ON_HOLD' : kind === 'REVERSE_TRANSFER' ? 'REVERSED' : 'PROCESSED'));
      }
      bind(state, 'instruction', value.providerRef, key(index(a), a.instructionId));
      action.result = value;
      return value;
    });
  }

  return {
    capabilities: b.operation('capabilities', async () => b.policy),
    startCheckout,
    lookupPayment: b.operation('lookupPayment', input => lookupPayment(input)),
    verifyReturn(ctx, a, body) {
      const bytes = body instanceof Uint8Array ? new Uint8Array(body) : new Uint8Array();
      return b.operation('lookupPayment', async (input, context) => {
        requireThat(context.authority.permissions.includes('payments-and-finance.verifyReturn'), 'FORBIDDEN');
        return lookupPayment(input, bytes);
      })(ctx, a);
    },
    submitInstruction: b.operation('submitInstruction', async (command, ctx, check) => {
      const seen = await repository.atomic(state => load(state, command).instructions.has(command.instructionId));
      if (!seen) {
        const { route, obligationId, attemptId } = command;
        const latest = await lookupPayment({ route, obligationId, attemptId });
        requireThat(latest.status === 'CAPTURED', latest.status === 'UNKNOWN' ? 'UNKNOWN_OUTCOME' : 'CONFLICT');
      }
      const prior = await repository.atomic(state => {
        reserve(state, ctx, 'submitInstruction', command);
        const row = load(state, command);
        const old = row.instructions.get(command.instructionId);
        if (old) {
          requireThat(same(command, old.command), 'IDEMPOTENCY_CONFLICT');
          return old.result;
        }
        const id = key(b.scope, command.instructionId);
        requireThat(!state.instructions.has(id), 'IDEMPOTENCY_CONFLICT');
        validateInstruction(row, command, b.policy, now());
        row.instructions.set(command.instructionId, { command, result: unknownOutcome });
        state.instructions.set(id, index(command));
      });
      if (prior) return prior;
      await check();
      try { return await reconcile(command, await b.send('submitInstruction', command)); }
      catch { return unknownOutcome; }
    }),
    lookupInstruction: b.operation('lookupInstruction', async a => {
      await repository.atomic(state => {
        const saved = load(state, a).instructions.get(a.instructionId);
        requireThat(saved && saved.command.captureId === a.captureId, 'NOT_FOUND');
      });
      return reconcile(a, await b.send('lookupInstruction', a));
    }),
    statement: b.operation('statement', async input => {
      requireThat(Date.parse(input.from) < Date.parse(input.until), 'INVALID_INPUT');
      const page = await b.send('statement', input);
      requireThat(same(page.route, input.route) && new Set(page.rows.map(r => r.rowId)).size === page.rows.length
        && new Set(page.rows.map(r => r.providerRef)).size === page.rows.length);
      return repository.atomic(state => {
        for (const line of page.rows) {
          const id = state.references.get(key(b.merchant, 'payment', line.providerPaymentId));
          const owner = id && state.attempts.get(id);
          requireThat(id && owner && same(owner.charge.route, page.route)
            && state.references.get(key(b.merchant, 'order', line.providerOrderId)) === id, 'FORBIDDEN');
          const credit = line.kind === 'CAPTURE' || line.kind === 'REVERSAL';
          const fees = line.feesPaise + line.taxPaise;
          requireThat(Number.isSafeInteger(fees) && (credit
            ? line.debitPaise === 0 && line.creditPaise + fees === line.amountPaise
            : line.creditPaise === 0 && line.debitPaise === line.amountPaise + fees));
          if (line.kind === 'CAPTURE') {
            requireThat(line.providerPaymentId === line.providerRef && owner.charge.amountPaise === line.amountPaise);
          } else {
            const item = [...owner.instructions.values()].find(i =>
              i.result.status !== 'UNKNOWN' && i.result.providerRef === line.providerRef);
            requireThat(item && item.command.amountPaise === line.amountPaise && item.result.status !== 'FAILED');
            const kind = item.command.kind;
            requireThat(line.kind === (kind === 'REVERSE_TRANSFER' ? 'REVERSAL'
              : kind === 'RELEASE' || kind === 'HOLD' ? 'PAYOUT' : kind));
            requireThat(item.result.status !== 'ON_HOLD' || line.settlement.status === 'ON_HOLD');
            requireThat(item.result.status !== 'PENDING' || line.settlement.status !== 'SETTLED');
          }
        }
        return page;
      });
    }),
    receiveCallback: b.receiveCallback,
  };
}
