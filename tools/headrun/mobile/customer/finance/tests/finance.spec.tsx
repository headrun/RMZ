import { afterEach, expect, test } from '@jest/globals';
import { createApiClient, type ApiRequest } from '@rmz/api-clients';
import { operations as ops, type Input, type OperationName } from '@rmz/contracts';
import { openEmployee, type Employee, type Pending } from '@rmz/employee-journeys';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react-native';
import { when } from '../../commerce/shared';
import type { Open } from '../../widgets';
import Finance, { Checkout } from '../index';
import type { Intent, Payer } from '../shared';

const sessions: Employee[] = [];
const identity = ops.getIdentitySession.example.output;
const future = () => new Date(Date.now() + 3_600_000).toISOString();
const past = () => new Date(Date.now() - 3_600_000).toISOString();
const forbidden = Symbol('denied');
type Reply = (path: string, request: ApiRequest, grant: string) => unknown;
const outlet = 'outlet-a';
const tower = 'tower-a';
const parking = 'parking-a';
const employment = 'employment-headrun';

// Use the actual generated client, journal and verified employee controller.
// Only the transport and the external provider handoff are simulated.
async function pilot(reply: Reply) {
  const calls: (ApiRequest & { grant: string })[] = [];
  const pending = new Map<string, Pending>();
  const grants = [employment, outlet, tower, parking].map(resourceId => ({
    ...identity.grants[0], resourceId, grantId: 'test-' + resourceId, startsAt: past(),
  }));
  let sequence = 0;
  const newId = () => 'test-finance-reference-' + ++sequence;
  function bind(resource: string, source: OperationName) {
    const grant = grants.find(g => g.resourceId === resource)!;
    const allowed: OperationName[] = ['getPaymentIntent', 'getPaymentMethods', 'createPaymentIntent', 'getPaymentBenefits',
      'listMyPaymentActivity', 'getRefund', 'startPaymentAttempt', 'getFinanceOperation', source];
    if (resource === employment) allowed.push('getIdentitySession');
    if (resource === parking) allowed.push('getParkingSession');
    const authority = {
      tenant: 'headrun', campus: 'headrun-pilot', role: 'employee', resource,
      principal: identity.uid, sessionId: identity.sessionId, grantId: grant.grantId,
      grantVersion: grant.version, permissions: allowed.map(name => ops[name].permission),
    };
    const api = createApiClient({
      authority, correlationId: newId,
      async transport(request) {
        calls.push({ ...request, grant: resource });
        const path = request.path.split('?')[0].slice('/api/v1'.length);
        const body = path === '/auth/session' ? { ...identity, grants, expiresAt: future() } :
          await reply(path, request, resource);
        return {
          status: body === forbidden ? 403 : 200,
          headers: { 'x-correlation-id': request.headers['x-correlation-id'] }, body,
        };
      },
    });
    return { api, authority, employmentId: employment, parentGrantId: grants[0].grantId };
  }
  const user = bind(employment, 'getEventRegistration');
  const food = bind(outlet, 'getFoodOrder');
  const bookings = bind(tower, 'getBooking');
  const mobility = bind(parking, 'getEvReservation');
  const employee = await openEmployee({
    identity: user, newId, staffedHelp: 'Pilot desk', onLock: async () => {}, checkout: async () => {},
    domains: { 'food-ordering': food, bookings, mobility },
    payers: { FOOD: food, BOOKING: bookings, PARKING: mobility, EV: mobility, EVENT: user },
    journal: {
      ttlMs: 3_600_000,
      async reserve(reference) {
        if (pending.size) return false;
        pending.set(reference.operationId, reference);
        return true;
      },
      async settle({ operationId }) { pending.delete(operationId); },
    },
  });
  sessions.push(employee);
  return { employee, calls, pending, posts: () => calls.filter(req => req.method === 'POST') };
}

afterEach(async () => {
  await cleanup();
  await Promise.all(sessions.splice(0).map(session => session.close()));
});

const meal = { sourceType: 'FOOD', sourceId: 'meal-42' } as const;
const order = { ...ops.getFoodOrder.example.output, status: 'AWAITING_FUNDING', outletId: outlet };
const opened: Intent = { ...ops.createPaymentIntent.example.output, ...meal };
const confirmed: Intent = { ...ops.getPaymentIntent.output.parse(ops.getPaymentIntent.example.output), ...meal, status: 'COMMITTED' };
const navigation = { close() {}, onPage() { return () => {}; } };
const noOpen: Open = () => {};
const vouchers = () => [{
  ...ops.getPaymentBenefits.example.output.vouchers[0], resourceId: outlet, validFrom: past(), expiresAt: future(),
}];
const rewards = () => ({ availablePoints: 40, paisePerPoint: 100, vouchers: vouchers() });
const select = (method: string | RegExp) => press(method, 'radio');
async function press(name: string | RegExp, role: 'button' | 'radio' = 'button') {
  await fireEvent.press(await screen.findByRole(role, { name }));
}
function panel(employee: Employee, recordId?: string) {
  return <Finance panel="payments" employee={employee} open={noOpen} recordId={recordId} {...navigation} />;
}
function checkout(employee: Employee, sourceType: Payer = 'FOOD', sourceId = meal.sourceId as string, obligationId?: string) {
  return <Checkout employee={employee} sourceType={sourceType} sourceId={sourceId} obligationId={obligationId}
    grossPaise={20000} onDone={() => {}} />;
}
function payment(item: Intent) {
  return { kind: 'PAYMENT', payment: item };
}

test('a discounted lunch uses points once, replaces the declined meal card on the same payment and rechecks its receipt', async () => {
  let current = { ...opened, cashDuePaise: 12000, benefitPaise: 4000 };
  const f = await pilot((path, req) => {
    if (path === '/payment-activity') return { items: [], rewards: rewards() };
    if (path === '/payment-benefits') return { availablePoints: 40, vouchers: vouchers() };
    if (path === '/orders/meal-42') return order;
    if (path.endsWith('/methods')) return { ...ops.getPaymentMethods.example.output, version: current.version };
    if (path.endsWith('/attempts')) {
      const { method } = JSON.parse(req.body!) as Input<'startPaymentAttempt'>;
      const attempt = { method, attemptId: 'attempt-' + current.version, amountPaise: 12000 };
      const version = current.version + 1;
      current = method === 'MEAL_CARD' ?
        { ...current, version: version + 1, latestAttempt: { ...attempt, status: 'DECLINED' } } :
        { ...current, status: 'COMMITTED', receiptId: 'receipt-1', version: version + 1,
          latestAttempt: { ...attempt, status: 'CAPTURED' } };
      return { obligationId: current.obligationId, version, attempt: { ...attempt, status: 'PENDING' }, flow: 'HOSTED' };
    }
    return current;
  });
  await render(checkout(f.employee));
  await select(/20% off/);
  await select('Use 40 points');
  expect(screen.getByText('₹120')).toBeTruthy();
  expect(screen.getByText(/No real money moves/)).toBeTruthy();
  await press('Review payment');
  await select('Meal card');
  await press(/Simulate payment/);
  await screen.findByText('Meal card declined');
  expect(screen.queryByRole('radio', { name: 'Meal card' })).toBeNull();
  expect(screen.queryByText('Payment receipt')).toBeNull();
  await select('Credit or debit card');
  await press(/Simulate payment/);
  await screen.findByText('receipt-1');
  expect(f.posts().map(req => JSON.parse(req.body!))).toEqual([
    { ...meal, voucherId: 'voucher-8', pointsToSpend: 40 },
    { expectedVersion: 1, method: 'MEAL_CARD' }, { expectedVersion: 3, method: 'CARD' },
  ]);
  expect(f.posts().slice(1).map(req => req.path)).toEqual(Array(2).fill('/api/v1/payment-intents/ob-8/attempts'));
  expect(f.posts().every(req => req.grant === outlet && req.headers['x-tenant-id'] === 'headrun' &&
    req.headers['x-campus-id'] === 'headrun-pilot')).toBe(true);
  expect(f.pending.size).toBe(0);
  current = { ...current, status: 'REVERSED', version: 6 };
  await press('Check status');
  await screen.findByText('Reversed');
  expect(screen.queryByText('Total paid')).toBeNull();
  expect(screen.queryByText('Payment receipt')).toBeNull();
  expect(screen.getByText('Original receipt')).toBeTruthy();
  expect(f.posts()).toHaveLength(3);
});

test('a free booking rechecks the zero balance, never requests payment methods or infers a confirmed booking', async () => {
  const source = { sourceType: 'BOOKING', sourceId: 'booking-12' } as const;
  const f = await pilot((path, request) => {
    if (path === '/payment-activity') return { items: [] };
    if (path === '/payment-benefits') return {
      availablePoints: 500, vouchers: [{ ...vouchers()[0], useFor: 'BOOKING', resourceId: tower, benefit: { kind: 'FREE_USE' } }],
    };
    if (path === '/bookings/booking-12') return { booking: { ...ops.createBookingHold.example.output, expiresAt: future() } };
    return { ...opened, ...source, discountPaise: 20000, cashDuePaise: 0, receiptId: 'free-1',
      status: request.method === 'POST' ? 'CONFIRMED' : 'COMMITTED' };
  });
  await render(checkout(f.employee, 'BOOKING', source.sourceId));
  await select(/Free use/);
  expect(screen.queryByText('Use points')).toBeNull();
  await press('Confirm free checkout');
  await screen.findByText('Payment complete');
  expect(screen.queryByText(/Booking confirmed/)).toBeNull();
  expect(f.posts().map(req => JSON.parse(req.body!))).toEqual([{ ...source, voucherId: 'voucher-8' }]);
  expect(f.posts()[0].grant).toBe(tower);
  expect(f.calls.some(req => req.path.endsWith('/methods'))).toBe(false);
});

test('a reopened order finds the original payment across pages and checks pending UPI without a second submission', async () => {
  const attempt = { ...ops.startPaymentAttempt.example.output.attempt, method: 'UPI' as const };
  let paid = false;
  const f = await pilot((path, req) => {
    if (path === '/payment-activity') return req.path.includes('cursor=older') ?
      { items: [payment(opened)] } : { items: [payment({ ...opened, sourceId: 'other-meal' })], nextCursor: 'older' };
    return paid ? { ...confirmed, latestAttempt: { ...attempt, status: 'CAPTURED' } } :
      { ...opened, status: 'PENDING', latestAttempt: attempt };
  });
  await render(checkout(f.employee));
  await screen.findByText('Checking payment');
  expect(screen.queryByText(/Simulate payment/)).toBeNull();
  expect(screen.getByText('UPI')).toBeTruthy();
  paid = true;
  await press('Check status');
  await screen.findByText('receipt-8');
  expect(f.posts()).toHaveLength(0);
});

test.each(['create', 'attempt'])('a lost %s reply retains its journal entry and resolves the original operation only', async phase => {
  let reviewed = false;
  let lost = false;
  const f = await pilot((path) => {
    if (path === '/payment-activity') return { items: phase === 'attempt' ? [payment(opened)] : [] };
    if (path === '/payment-benefits') return { availablePoints: 0, vouchers: [] };
    if (path === '/orders/meal-42') return order;
    if (path.endsWith('/methods')) return ops.getPaymentMethods.example.output;
    if (path.startsWith('/finance/operations/')) return reviewed ?
      { status: 'COMMITTED', resultId: phase === 'create' ? 'ob-8' : 'attempt-8' } : { status: 'PENDING' };
    if (path === '/payment-intents' || path.endsWith('/attempts')) {
      lost = true;
      throw new Error('connection interrupted');
    }
    return lost ? confirmed : opened;
  });
  await render(checkout(f.employee));
  if (phase === 'attempt') {
    await select('Meal card');
    await press(/Simulate payment/);
  } else await press('Review payment');
  await screen.findByText('Confirmation pending');
  const [operationId] = f.pending.keys();
  expect(operationId).toBe(f.posts()[0].headers['idempotency-key']);
  await press('Check status');
  await screen.findByText(/no final result yet/);
  expect(f.pending.size).toBe(1);
  expect(screen.queryByRole('radio')).toBeNull();
  reviewed = true;
  await press('Check status');
  await screen.findByText('receipt-8');
  expect(f.calls.filter(r => r.path.includes('/finance/operations/')).map(r => r.path))
    .toEqual(Array(2).fill('/api/v1/finance/operations/' + operationId));
  expect(f.posts()).toHaveLength(1);
  expect(f.pending.size).toBe(0);
});

test('a missing response before receipt stays unresolved, even on repeat status checks', async () => {
  const f = await pilot(path => {
    if (path === '/orders/meal-42') return order;
    if (path === '/payment-activity') return { items: [payment(opened)] };
    if (path.endsWith('/methods')) return ops.getPaymentMethods.example.output;
    if (path.endsWith('/attempts')) throw new Error('not delivered');
    if (path.startsWith('/finance/operations/')) return { status: 'REVIEW' };
    return opened;
  });
  await render(checkout(f.employee));
  await select('UPI');
  await press(/Simulate payment/);
  for (let i = 0; i < 2; i++) {
    await press('Check status');
    await screen.findByText('Campus review needed');
  }
  expect(screen.queryByText(/Simulate payment/)).toBeNull();
  expect(f.pending.size).toBe(1);
  expect(f.posts()).toHaveLength(1);
});

test('a pending UPI payment survives leaving checkout, reauth reads only and a superseded account cannot display it', async () => {
  const current = { ...opened, latestAttempt: { ...ops.startPaymentAttempt.example.output.attempt, method: 'UPI' }, status: 'PENDING' };
  const f = await pilot(() => current);
  const view = await render(panel(f.employee, 'FOOD/ob-8'));
  await screen.findByText('Checking payment');
  await act(async () => { await f.employee.close(); });
  expect(screen.queryByText('Checking payment')).toBeNull();
  expect(screen.queryByText('ob-8')).toBeNull();
  const resumed = await pilot(() => confirmed);
  await view.rerender(panel(resumed.employee, 'FOOD/ob-8'));
  await screen.findByText('receipt-8');
  const other = await pilot(() => forbidden);
  await view.rerender(panel(other.employee, 'FOOD/ob-8'));
  expect(screen.queryByText('receipt-8')).toBeNull();
  await screen.findByText(/unavailable for your campus access/);
  expect([...resumed.posts(), ...other.posts(), ...f.posts()]).toHaveLength(0);
});

test('scope replacement drops a late receipt, mismatched source and wrong grant never authorize a payment', async () => {
  let finish!: (intent: Intent) => void;
  const promise = new Promise<Intent>(resolve => { finish = resolve; });
  const old = await pilot(() => promise);
  const other = await pilot(() => confirmed);
  const view = await render(panel(old.employee, 'FOOD/ob-8'));
  await screen.findByText('Loading…');
  await view.rerender(panel(other.employee, 'EVENT/ob-8'));
  await screen.findByText(/unavailable for your campus access/);
  await act(async () => { finish(confirmed); });
  expect(screen.queryByText('receipt-8')).toBeNull();
  expect(screen.queryByText(/Simulate payment/)).toBeNull();
  await view.rerender(checkout(other.employee, 'FOOD', 'different-order', 'ob-8'));
  await screen.findByText(/unavailable for your campus access/);
  expect(other.posts()).toHaveLength(0);
});

test('refund history rechecks the original grant, withholds completion while pending and links the original receipt', async () => {
  const capturedAt = '2026-12-15T12:12:00Z';
  const refundedAt = '2026-12-15T12:21:00Z';
  const original: Intent = { ...confirmed, capturedAt, sourceType: 'BOOKING', sourceId: 'booking-12', status: 'REVERSED' };
  const refund = { ...ops.getRefund.example.output, refundedAt, reason: 'EXPIRED' };
  const item = { kind: 'REFUND', refund };
  let done = false;
  const f = await pilot((path, req, grant) => {
    if (path === '/payment-activity') {
      if (grant !== tower) return { items: [] };
      return { items: req.path.includes('obligationId') ? [item, payment(original)] : [item] };
    }
    if (path === '/refunds/refund-8') return done ? refund :
      { ...ops.getRefund.example.output, status: 'PENDING', pointsReversed: 0 };
    if (path === '/bookings/booking-12') return {
      booking: { ...ops.cancelBooking.example.output, bookingId: 'booking-12', state: 'EXPIRED', recovery: 'REVERSED' },
    };
    return original;
  });
  await render(panel(f.employee));
  await press(/₹160 refunded/);
  await screen.findByText('Refund pending');
  expect(screen.queryByText('Cash refunded')).toBeNull();
  expect(screen.queryByText('Refund completed')).toBeNull();
  expect(screen.queryByText('Find another slot')).toBeNull();
  done = true;
  await press('Check refund status');
  await screen.findByText('₹160 refunded');
  await screen.findByText(/Hold expired/);
  expect(screen.queryByText(/Hold deadline/)).toBeNull();
  expect(screen.getByText(/hold expired before the payment/)).toBeTruthy();
  expect(screen.getByText(when(capturedAt))).toBeTruthy();
  expect(screen.getByText(when(refundedAt))).toBeTruthy();
  expect(screen.getByText('Points reversed')).toBeTruthy();
  await press('View original payment');
  await screen.findByText('Original receipt');
  await screen.findByText('Refund completed');
  expect(screen.getByText('Payment received')).toBeTruthy();
  expect(screen.queryByText('Payment complete')).toBeNull();
  expect(f.calls.filter(r => r.path.includes('/refunds/') || r.path.includes('/payment-intents/'))
    .every(r => r.grant === tower)).toBe(true);
  expect(f.calls.filter(r => r.path.includes('payment-activity') && !r.path.includes('obligationId')).map(r => r.grant).sort())
    .toEqual([outlet, tower, parking, employment].sort());
  expect(f.posts()).toHaveLength(0);
});

test('vouchers show terms by grant, the ledger separates earned, spent, restored and reversed points', async () => {
  const visits: Parameters<Open>[] = [];
  const f = await pilot((path, req, grant) => {
    const mealBenefit = rewards();
    if (grant === tower) return {
      items: [], rewards: { ...mealBenefit, vouchers: [{ ...vouchers()[0], resourceId: tower, useFor: 'BOOKING',
        voucherId: 'court', benefit: { kind: 'FREE_USE' } }] },
    };
    if (grant === parking) return {
      items: [], rewards: { ...mealBenefit, vouchers: [{ ...vouchers()[0], resourceId: parking, useFor: 'PARKING',
        voucherId: 'garage', benefit: { kind: 'FREE_USE' } }] },
    };
    if (req.path.includes('cursor=second')) return { items: [] };
    const points = { spent: 20, earned: 5, restored: 20, reversed: 5, postedAt: past() };
    return { rewards: mealBenefit, items: [{ ...payment(confirmed), rewards: points }], nextCursor: 'second' };
  });
  await render(<Finance employee={f.employee} panel="benefits" {...navigation} open={(...args) => visits.push(args)} />);
  await screen.findByText('40 points');
  await press(/20% off/);
  await press('Choose a meal');
  await press(/Free use · court/);
  await press('Choose a space');
  await press(/Free use · garage/);
  await press('Open parking');
  for (const label of ['+5', '−20', '+20', '−5']) expect(screen.getByText(label)).toBeTruthy();
  await press('Payment · ob-8');
  expect(visits).toEqual([['order'], ['room'], ['parking'], ['payments', 'FOOD/ob-8']]);
  await press('Next page');
  await screen.findByText(/No points changes/);
  await press('Previous page');
  await screen.findByText('Earned');
  expect(f.posts()).toHaveLength(0);
});

test.each(['EVENT', 'EV', 'PARKING'] as const)('%s uses the current source and grant, with no meal benefits', async sourceType => {
  const event = sourceType === 'EVENT';
  const parkingFee = sourceType === 'PARKING';
  const sourceId = event ? 'reg-42' : parkingFee ? 'park-1' : 'ev-1';
  const obligationId = parkingFee ? 'due-1' : event ? 'ob-8' : 'due-3';
  const settlement = { obligationId, feePaise: 20000, benefitPaise: 0, cashPaise: 20000 };
  const item = { ...opened, sourceType, sourceId, obligationId, cashDuePaise: 20000, discountPaise: 0 };
  let status: Intent = item;
  const f = await pilot((path) => {
    if (path === '/payment-activity') return { items: [] };
    if (path === '/registrations/reg-42') return { ...ops.registerForEvent.example.output, holdUntil: future() };
    if (path === '/ev/reservations/ev-1') return { ...ops.reserveEvSlot.example.output, holdExpiresAt: future(),
      settlement: { ...settlement, state: 'PENDING' } };
    if (path === '/parking/sessions/park-1') return { ...ops.getParkingSession.example.output,
      settlement: { ...settlement, state: 'REQUESTED' } };
    if (path.endsWith('/methods')) return { version: 1, methods: [{ method: 'UPI', flow: 'REDIRECT' }] };
    if (path.endsWith('/attempts')) {
      const attempt = { attemptId: 'attempt-1', method: 'UPI', amountPaise: 20000, status: 'PENDING' } as const;
      status = { ...item, version: 2, latestAttempt: attempt, status: 'PENDING' };
      return { obligationId, attempt, version: 2, flow: 'REDIRECT' };
    }
    return status;
  });
  await render(checkout(f.employee, sourceType, sourceId, event ? undefined : obligationId));
  if (!parkingFee) await press('Review payment');
  await select('UPI');
  await press(/Simulate payment/);
  await screen.findByText('Checking payment');
  expect(f.calls.some(r => r.path.includes('payment-benefits'))).toBe(false);
  expect(f.posts().every(req => req.grant === (event ? employment : parking))).toBe(true);
  expect(f.posts().filter(r => r.path.endsWith('/payment-intents'))).toHaveLength(parkingFee ? 0 : 1);
  expect(f.posts().at(-1)?.path).toBe('/api/v1/payment-intents/' + obligationId + '/attempts');
  expect(f.pending.size).toBe(0);
});

test('a stale booking cannot show a pay action even if its obligation is still open', async () => {
  const payment = { ...opened, sourceType: 'BOOKING', sourceId: 'booking-12' } as const;
  const f = await pilot(path => path.startsWith('/bookings/') ?
    { booking: { ...ops.createBookingHold.example.output, expiresAt: past() } } : payment);
  await render(panel(f.employee, 'BOOKING/ob-8'));
  await screen.findByRole('alert');
  expect(screen.queryByText(/Simulate payment/)).toBeNull();
  expect(f.calls.some(r => r.path.endsWith('/methods'))).toBe(false);
  expect(f.posts()).toHaveLength(0);
});
