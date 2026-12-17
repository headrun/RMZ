import { createHmac } from 'node:crypto';
import { payments, pos } from '../../../../specs/integrations/commerce/contract.ts';
import type { z } from 'zod';
import { digest, hint, key, requireThat, unknownOutcome } from './boundary.ts';
import type { CallbackHint, Delivery, PaymentExchange, PosExchange, Repository } from './boundary.ts';
import { paymentAdapter, paymentJournal } from './payment.ts';
import type { PaymentSettings } from './payment.ts';
import { posAdapter, posJournal } from './pos.ts';
import type { PosSettings } from './pos.ts';
import { matchSignature, razorpaySignatures, simulationSettlement } from './signatures.ts';

// Local, isolated simulations only. A failed atomic change leaves the prior snapshot intact.
function memory<T>(initial: T): Repository<T> {
  let snapshot = initial;
  return {
    async atomic(change) {
      const next = structuredClone(snapshot);
      const result = change(next);
      snapshot = next;
      return structuredClone(result);
    },
  };
}

type Fault = 'BEFORE_RECEIPT' | 'AFTER_COMMIT' | 'NO_REPLY';
function controls<O extends string>() {
  const faults = new Map<O, Fault>();
  const counts = new Map<O, number>();
  return {
    failNext(operation: O, fault: Fault) { faults.set(operation, fault); },
    calls(operation: O) { return counts.get(operation) ?? 0; },
    async run(operation: O, execute: () => unknown, signal: AbortSignal) {
      counts.set(operation, (counts.get(operation) ?? 0) + 1);
      const fault = faults.get(operation);
      faults.delete(operation);
      if (fault === 'BEFORE_RECEIPT') throw new Error('offline');
      const value = execute();
      if (fault === 'AFTER_COMMIT') throw new Error('lost');
      if (fault === 'NO_REPLY') {
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        throw new Error('timed out');
      }
      return value;
    },
  };
}

const sign = (secret: string, message: string | Uint8Array) =>
  createHmac('sha256', secret).update(message).digest('hex');
const ref = (...values: unknown[]) => digest(key(...values)).slice(0, 24);

type PaymentOptions = Omit<PaymentSettings, 'transport' | 'repository'> & { seed: string };
type Observation = z.infer<typeof payments.lookupPayment.output>;
type Instruction = z.infer<typeof payments.lookupInstruction.output>;
type Statement = z.infer<typeof payments.statement.output>;
export function createPaymentSimulator(config: PaymentOptions) {
  const { now, seed } = config;
  const route = payments.capabilities.input.parse(config.route);
  const policy = payments.capabilities.output.parse(config.policy);
  const repository = memory(paymentJournal());
  const attempts = new Map<string, { launch: z.infer<typeof payments.startCheckout.output>;
    amountPaise: number; status: Observation }>();
  const instructions = new Map<string, Instruction>();
  const payouts = new Set<string>();
  const pendingRefunds = new Set<string>();
  const controlsForPayment = controls<PaymentExchange['operation']>();
  const { calls, failNext } = controlsForPayment;
  let nextStatus: 'PENDING' | 'FAILED' | undefined;
  const hook = 'demo-hook-' + seed;
  const checkout = 'demo-return-' + seed;
  let rows: Statement['rows'] = [];
  const signatures = razorpaySignatures(checkout, hook);
  const settlement = simulationSettlement(hook, id => {
    const batch = rows.filter(r => r.settlement.status === 'SETTLED' && r.settlement.settlementId === id);
    const [line] = batch;
    if (batch.length !== 1 || line.kind !== 'PAYOUT') return;
    const action = [...instructions.values()].find(item => item.status === 'PROCESSED' &&
      payouts.has(item.instructionId) && item.providerRef === line.providerRef);
    if (!action || action.status !== 'PROCESSED' || action.amountPaise !== line.amountPaise) return;
    const payment = attempts.get(action.attemptId)?.status;
    if (payment?.status === 'CAPTURED' && payment.providerPaymentId === line.providerPaymentId &&
      payment.providerOrderId === line.providerOrderId) return payment.providerOrderId;
  });
  const adapter = paymentAdapter({
    ...config, repository,
    transport: {
      environment: 'SIMULATION', ...signatures,
      async authenticate(delivery) {
        return await signatures.authenticate(delivery) ?? settlement(delivery);
      },
      send(request, signal) {
        return controlsForPayment.run(request.operation, () => {
          switch (request.operation) {
            case 'capabilities': return policy;
            case 'startCheckout': {
              const { attemptId, obligationId, method, amountPaise } = request.input;
              const k = { route, attemptId, obligationId, providerOrderId: 'order_' + ref(seed, attemptId) };
              const launch = { ...k, checkoutHandle: 'handle_' + ref(seed, attemptId),
                expiresAt: new Date(now() + 300_000).toISOString(), flow: policy.methods.find(m => m.method === method)!.flow };
              attempts.set(attemptId, { launch, amountPaise, status: { ...k, status: 'PENDING' } });
              return launch;
            }
            case 'lookupPayment': return attempts.get(request.input.attemptId)?.status ?? unknownOutcome;
            case 'submitInstruction': {
              const { instructionId, captureId, obligationId, attemptId, amountPaise, kind } = request.input;
              const status = nextStatus ?? (kind === 'HOLD' ? 'ON_HOLD' : kind === 'REVERSE_TRANSFER' ? 'REVERSED' : 'PROCESSED');
              nextStatus = undefined;
              const result: Instruction = { route, instructionId, captureId, obligationId, attemptId,
                amountPaise, currency: 'INR', status, providerRef: 'action_' + ref(seed, instructionId) };
              instructions.set(instructionId, result);
              if (kind === 'PAYOUT') payouts.add(instructionId);
              const record = attempts.get(attemptId);
              if (kind === 'REFUND' && status === 'PENDING') pendingRefunds.add(instructionId);
              if (kind === 'REFUND' && status === 'PROCESSED' && record?.status.status === 'CAPTURED') {
                record.status.refundedPaise += amountPaise;
              }
              return result;
            }
            case 'lookupInstruction': return instructions.get(request.input.instructionId) ?? unknownOutcome;
            case 'statement': return { route, rows, nextCursor: null };
          }
        }, signal);
      },
    },
  }, true);
  function lookup(id: string) {
    const record = attempts.get(id);
    requireThat(record && 'providerOrderId' in record.launch, 'NOT_FOUND');
    const { attemptId, obligationId, providerOrderId } = record.launch;
    return { record, identity: { route, attemptId, obligationId, providerOrderId },
      providerPaymentId: 'pay_' + ref(seed, attemptId) };
  }
  return Object.assign(adapter, { admin: {
    calls, failNext,
    nextInstruction(status: 'PENDING' | 'FAILED') { nextStatus = status; },
    resolveInstruction(id: string, status: 'PROCESSED' | 'FAILED') {
      const item = instructions.get(id);
      requireThat(item?.status === 'PENDING');
      const record = attempts.get(item.attemptId);
      if (pendingRefunds.delete(id) && status === 'PROCESSED' && record?.status.status === 'CAPTURED') {
        record.status.refundedPaise += item.amountPaise;
      }
      item.status = status;
    },
    observe(id: string, status: 'PENDING' | 'AUTHORISED' | 'DECLINED' | 'CAPTURED', refundedPaise = 0) {
      const { record, identity, providerPaymentId } = lookup(id);
      record.status = status === 'CAPTURED' ? { ...identity, status, providerPaymentId, currency: 'INR',
        amountPaise: record.amountPaise, refundedPaise } : { ...identity, status };
    },
    statement(value: Statement['rows']) { rows = structuredClone(value); },
    settlementCallback(settlementId: string, eventId: string): Delivery {
      const rawBody = Buffer.from(JSON.stringify({ entity: 'event', account_id: route.accountId,
        created_at: Math.floor(now() / 1000), event: 'settlement.processed',
        payload: { settlement: { entity: { entity: 'settlement', id: settlementId, status: 'processed' } } } }));
      return { rawBody, eventId, signature: sign(hook, rawBody) };
    },
    checkoutReturn(id: string) {
      const { identity, providerPaymentId } = lookup(id);
      return Buffer.from(JSON.stringify({ razorpay_order_id: identity.providerOrderId,
        razorpay_payment_id: providerPaymentId, razorpay_signature: sign(checkout, identity.providerOrderId + '|' + providerPaymentId) }));
    },
    callback(id: string, eventId: string): Delivery {
      const { identity, providerPaymentId } = lookup(id);
      const rawBody = Buffer.from(JSON.stringify({ entity: 'event', account_id: route.accountId,
        created_at: Math.floor(now() / 1000), event: 'payment.captured',
        payload: { payment: { entity: { entity: 'payment', id: providerPaymentId,
          order_id: identity.providerOrderId, currency: 'INR' } } } }));
      return { rawBody, eventId, signature: sign(hook, rawBody) };
    },
    inbox: () => repository.atomic(state => [...state.inbox.values()]),
  } });
}

type PosOptions = Omit<PosSettings, 'transport' | 'repository'> & { seed: string; menu: z.infer<typeof pos.menu.output> };
type Ticket = z.infer<typeof pos.lookup.input>;
type Status = z.infer<typeof pos.lookup.output>;
export function createPosSimulator(config: PosOptions) {
  const { seed, now } = config;
  const route = pos.capabilities.input.parse(config.route);
  const repository = memory(posJournal());
  const secret = 'demo-pos-' + seed;
  const entries = new Map<string, Status>();
  let menu = pos.menu.output.parse(config.menu);
  const simulated = controls<PosExchange['operation']>();
  const { calls, failNext } = simulated;
  let event = 0;
  function record(ticket: Ticket, status: Exclude<Status['status'], 'UNKNOWN'>) {
    const { orderId, posReference } = ticket;
    const base = { route, orderId, posReference, eventId: 'event-' + (++event), posOrderId: 'pos-' + ref(seed, posReference) };
    const value: Status = status === 'REJECTED' ? { ...base, status, reasonCode: 'SOLD_OUT' } : { ...base, status };
    entries.set(posReference, value);
    return value;
  }
  const provider = posAdapter({
    ...config, repository,
    transport: {
      environment: 'SIMULATION',
      async authenticate({ rawBody, signature }) {
        if (!matchSignature(secret, rawBody, signature)) return null;
        return hint.parse(JSON.parse(Buffer.from(rawBody).toString('utf8')));
      },
      send(request, signal) {
        return simulated.run(request.operation, () => {
          switch (request.operation) {
            case 'capabilities': return config.policy;
            case 'menu': return menu;
            case 'lookup': return entries.get(request.input.posReference) ?? unknownOutcome;
            case 'cancel': return record(request.input, 'CANCELLED');
            case 'submit': {
              const order = request.input;
              const previous = entries.get(order.posReference);
              if (previous) return previous;
              const lines = order.lines.map(line => ({ line, item: menu.items.find(i => i.sku === line.sku) }));
              if (menu.version !== order.menuVersion || lines.some(({ item, line }) =>
                !item || item.pricePaise !== line.pricePaise || item.stock < line.quantity)) return record(order, 'REJECTED');
              for (const { item, line } of lines) item!.stock -= line.quantity;
              menu.version++;
              menu.asOf = new Date(now()).toISOString();
              return record(order, 'ACCEPTED');
            }
          }
        }, signal);
      },
    },
  }, true);
  return Object.assign(provider, { admin: {
    calls, failNext,
    setMenu(next: PosOptions['menu']) { menu = pos.menu.output.parse(next); },
    observe(posReference: string, status: Exclude<Status['status'], 'UNKNOWN'>) {
      const saved = entries.get(posReference);
      requireThat(saved && saved.status !== 'UNKNOWN', 'NOT_FOUND');
      record(saved, status);
    },
    callback(providerRef: string, eventId: string): Delivery {
      const payload: CallbackHint = { accountId: route.accountId, providerRef, occurredAt: new Date(now()).toISOString() };
      const rawBody = Buffer.from(JSON.stringify(payload));
      return { rawBody, eventId, signature: sign(secret, rawBody) };
    },
    inbox: () => repository.atomic(state => [...state.inbox.values()]),
  } });
}
