import { expect, jest, test } from '@jest/globals';
import { operations, type Output } from '@rmz/contracts';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import Services from '../index';
import { receiptText } from '../parking';
import { button, close, employeeFor, forbidden, press, type Request } from './fixtures';

type Session = Output<'getParkingSession'>;
type Reservation = Output<'getEvReservation'>;
const vehicle = { id: 'vehicle-a', plateHint: '••21', version: 1 };
const second = { id: 'vehicle-b', plateHint: '••22', version: 1 };
const parked = operations.getParkingSession.output.parse({
  ...operations.openParkingSession.example.output, vehicleId: vehicle.id,
});
const amount = { obligationId: 'original', feePaise: 5000, cashPaise: 5000, benefitPaise: 0 };
const paid = { ...amount, state: 'SETTLED', receiptId: 'receipt-21' } as const;
const active = (ms: number) => new Date(Date.now() + ms).toISOString();
const posts = (requests: Request[]) => requests.filter(row => row.method === 'POST');
const absent = (name: string) => expect(screen.queryByRole('button', { name })).toBeNull();

function pilot(request: Request) {
  if (request.path.endsWith('/mobility/vehicles')) return { vehicles: [vehicle, second] };
  if (request.path.endsWith('/parking/sessions')) return { sessions: [] };
  if (request.path.endsWith('/parking/availability')) return operations.getParkingAvailability.example.output;
  throw Error('Unexpected request for ' + request.path);
}

test('Self-parking reveals only the assigned vehicle ID on request and removes it on lock', async () => {
  const registered = { id: 'vehicle-m' + 'abcd'.repeat(8), plateHint: '••CDABCD', version: 1 };
  const { employee, requests } = await employeeFor(request => request.path.endsWith('/mobility/vehicles')
    ? { vehicles: [registered] } : pilot(request));
  await render(<Services employee={employee} panel="parking" close={close} />);
  await screen.findByText('No parking sessions yet');
  expect(screen.queryByText(registered.id)).toBeNull();
  expect(requests.some(request => request.path.endsWith('/mobility/vehicles'))).toBe(false);
  await press('Self-parking');
  expect((await screen.findByText(registered.id)).props.selectable).toBe(true);
  expect(screen.getByText(registered.plateHint)).toBeTruthy();
  expect(screen.queryByText(vehicle.id)).toBeNull();
  expect(requests.filter(request => request.path.endsWith('/mobility/vehicles')).map(request => request.resource))
    .toEqual(['parking-a']);
  expect(posts(requests)).toHaveLength(0);
  await act(async () => { await employee.close(); });
  expect(screen.queryByText(registered.id)).toBeNull();
});

test('Free counts, a walk to the correct level and masked vehicle details use the employee grant', async () => {
  const open = jest.fn();
  let row = parked;
  let count = 2;
  const { employee, requests } = await employeeFor(request => {
    if (request.path.endsWith('/parking/availability')) return {
      ...operations.getParkingAvailability.example.output,
      levels: [{ level: 'B1', fixedFree: 1, flexibleFree: count }, { level: 'B2', fixedFree: 0, flexibleFree: 0 }],
    };
    if (request.path.endsWith('/parking/sessions')) return { sessions: [row] };
    if (request.path.endsWith('/parking/sessions/' + row.id)) return row;
    return pilot(request);
  });
  await render(<Services employee={employee} panel="parking" close={close} open={open} />);
  expect(await screen.findByText('••21')).toBeTruthy();
  expect(await screen.findByText('3 free · 2 flexible · 1 fixed')).toBeTruthy();
  await press('Walk to my car');
  expect(open).toHaveBeenLastCalledWith('directions', 'parking-b1');
  await press(/^B2, 0 free/);
  expect(open).toHaveBeenLastCalledWith('directions', 'parking-b2');
  count = 0;
  await press('Refresh availability');
  expect(await screen.findByText('1 free · 0 flexible · 1 fixed')).toBeTruthy();
  row = { ...row, state: 'EXITED', exitedAt: '2027-01-05T12:10:00Z', settlement: paid };
  await press('Refresh parking');
  await press('View receipt');
  expect(await screen.findByText('Exit')).toBeTruthy();
  expect(screen.getByText('••21')).toBeTruthy();
  expect(receiptText(row)).toMatch(/\nExit  5 Jan/);
  expect(receiptText(row)).not.toMatch(/••21|vehicle-a|original|park-1|bay-1/);
  expect(receiptText({ ...row, payer: 'VISITOR' })).toBeUndefined();
  await press('Payment details');
  expect(open).toHaveBeenLastCalledWith('payments', 'PARKING/original');
  absent('Walk to my car');
  expect(posts(requests)).toHaveLength(0);
});

test('Valet terms reset on a vehicle change and only the staff acceptance opens custody', async () => {
  const request = { ...operations.requestValetDropoff.example.output, vehicleId: second.id };
  let queued = false;
  let accepted = false;
  const { employee, requests } = await employeeFor(call => {
    if (call.path.endsWith('/parking/dropoffs')) {
      if (call.method === 'POST') { queued = true; return request; }
      return { dropoffs: accepted ? [{ ...request, state: 'ACCEPTED', sessionId: parked.id }] : queued ? [request] : [] };
    }
    if (call.path.endsWith('/parking/sessions/' + parked.id)) return {
      ...parked, vehicleId: second.id, service: { mode: 'VALET', custody: { state: 'PARKED' } },
    };
    return pilot(call);
  });
  await render(<Services employee={employee} panel="parking" close={close} />);
  await press('Valet drop-off');
  await press('View valet terms');
  expect(await screen.findByText(/before handing over the keys/)).toBeTruthy();
  await press('Confirm drop-off');
  expect(posts(requests)).toHaveLength(0);
  const agree = async () => fireEvent.press(await screen.findByRole('checkbox', { name: 'Accept valet terms' }));
  await agree();
  await press('Vehicle, ••21');
  await press('Choose vehicle, ••22');
  await press('Confirm drop-off');
  expect(posts(requests)).toHaveLength(0);
  await agree();
  await press('Confirm drop-off');
  expect(await screen.findByText(/Drop-off requested/)).toBeTruthy();
  expect(posts(requests).map(row => JSON.parse(row.body!))).toEqual([{ vehicleId: second.id, termsAccepted: true }]);
  absent('Confirm drop-off');
  absent('Show return PIN');
  accepted = true;
  await press('Refresh drop-offs');
  await press(/^View valet parking/);
  await button('Request valet return');
  absent('Show return PIN');
  expect(screen.getByText('••22')).toBeTruthy();
});

test('Valet PIN needs an explicit reveal, expires, clears on a covered page and never enters a mutation', async () => {
  let row: Session = { ...parked, service: { mode: 'VALET', custody: { state: 'PARKED' } } };
  const open = jest.fn();
  let reveals = 0;
  const { employee, requests } = await employeeFor(request => {
    if (request.path.endsWith('/parking/sessions/' + row.id)) return row;
    if (request.path.endsWith('/retrieval')) {
      row = { ...row, version: 2, service: { mode: 'VALET', custody: { state: 'REQUESTED', requestedAt: active(0) } } };
      return row;
    }
    if (request.path.endsWith('/pin')) {
      reveals++;
      return { id: row.id, pin: '012345', expiresAt: active(reveals === 1 ? 5_000 : 60_000) };
    }
    return pilot(request);
  });
  const panel = (active: boolean) => <Services employee={employee} panel="parking" close={close} open={open}
    recordId={row.id} active={active} />;
  const view = await render(panel(true));
  await press('Request valet return');
  expect(await screen.findByText(/Pilot estimate · \d\d:\d\d IST/)).toBeTruthy();
  absent('Show return PIN');
  row = { ...row, version: 3, service: { mode: 'VALET', custody: {
    state: 'REQUESTED', requestedAt: active(-3_000), readyAt: active(0),
  } } };
  await press('Refresh parking');
  expect(await screen.findByText('Car is ready')).toBeTruthy();
  await press('Directions to lobby');
  expect(open).toHaveBeenLastCalledWith('directions', 'lobby-a');
  await press('Contact valet');
  expect(open).toHaveBeenLastCalledWith('help', 'valet-' + row.id);
  expect(reveals).toBe(0);
  jest.useFakeTimers();
  try {
    for (const ms of [5_000, 30_000]) {
      await press('Show return PIN');
      expect(await screen.findByText('012345')).toBeTruthy();
      await act(async () => { await jest.advanceTimersByTimeAsync(ms); });
      expect(screen.queryByText('012345')).toBeNull();
    }
  } finally { jest.useRealTimers(); }
  await press('Show return PIN');
  await press('Hide return PIN');
  expect(screen.queryByText('012345')).toBeNull();
  await press('Show return PIN');
  expect(await screen.findByText('012345')).toBeTruthy();
  await view.rerender(panel(false));
  expect(screen.queryByText('012345')).toBeNull();
  await view.rerender(panel(true));
  expect(screen.queryByText('012345')).toBeNull();
  expect(reveals).toBe(4);
  expect(posts(requests)).toHaveLength(1);
  expect(posts(requests)[0].body).not.toContain('012345');
  await press('Show return PIN');
  expect(await screen.findByText('012345')).toBeTruthy();
  await act(async () => { await employee.close(); });
  expect(screen.queryByText('012345')).toBeNull();
});

test('A late PIN cannot reopen a covered session and refusal never displays a code', async () => {
  let finish!: () => void;
  const wait = new Promise<void>(resolve => { finish = resolve; });
  let lookup = 0;
  const { employee } = await employeeFor(async request => {
    if (request.path.endsWith('/parking/sessions/' + parked.id)) return {
      ...parked, service: { mode: 'VALET', custody: { state: 'REQUESTED', readyAt: active(0) } },
    };
    if (request.path.endsWith('/pin')) {
      if (++lookup > 1) return forbidden;
      await wait;
      return { id: parked.id, pin: '654321', expiresAt: active(60_000) };
    }
    return pilot(request);
  });
  const panel = (active: boolean) => <Services employee={employee} panel="parking" close={close} active={active} recordId={parked.id} />;
  const rendered = await render(panel(true));
  await press('Show return PIN');
  await waitFor(() => expect(lookup).toBe(1));
  await rendered.rerender(panel(false));
  await act(async () => { finish(); await wait; });
  await rendered.rerender(panel(true));
  expect(screen.queryByText('654321')).toBeNull();
  await press('Show return PIN');
  expect(await screen.findByText(/unavailable for your campus access/)).toBeTruthy();
  expect(screen.queryByText('654321')).toBeNull();
  absent('Show return PIN');
});

test('Active handover observes staff readiness, pauses under the pass and stops on return', async () => {
  jest.useFakeTimers();
  const tick = async (ms: number) => act(async () => { await jest.advanceTimersByTimeAsync(ms); });
  try {
    let row: Session = { ...parked, service: { mode: 'VALET', custody: { state: 'REQUESTED', requestedAt: active(0) } } };
    const { employee, requests, mobilityObserver } = await employeeFor(request =>
      request.path.endsWith('/parking/sessions/' + row.id) ? row : pilot(request));
    const detail = (active: boolean) => <Services employee={employee} panel="parking" recordId={row.id}
      close={close} active={active} mobilityObserver={mobilityObserver} />;
    const view = await render(detail(true));
    await tick(100);
    expect(screen.getByText(/when the valet marks your car ready/)).toBeTruthy();
    absent('Show return PIN');
    await view.rerender(detail(false));
    const paused = requests.length;
    await tick(6_000);
    expect(requests).toHaveLength(paused);
    await view.rerender(detail(true));
    await tick(100);
    row = { ...row, version: 2, service: { mode: 'VALET', custody: { state: 'REQUESTED', readyAt: active(0) } } };
    await tick(2_200);
    expect(screen.getByText('Car is ready')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Show return PIN' })).toBeTruthy();
    row = { ...row, version: 3, service: { mode: 'VALET', custody: { state: 'RETURNED' } } };
    await tick(2_200);
    expect(screen.getByText('Returned')).toBeTruthy();
    absent('Show return PIN');
    const stopped = requests.length;
    await tick(6_000);
    expect(requests).toHaveLength(stopped);
    expect(requests.every(item => item.method === 'GET' && !item.path.endsWith('/pin'))).toBe(true);
  } finally { jest.useRealTimers(); }
});

function slot() {
  const start = Date.now() - 60_000;
  return {
    ...operations.listEvSlots.example.output.slots[0],
    connector: 'CCS2', powerKw: 50, feePaise: 5000, benefitPaise: 0,
    startsAt: new Date(start).toISOString(), endsAt: new Date(start + 3_600_000).toISOString(),
  };
}

function held(): Reservation {
  return { ...operations.reserveEvSlot.example.output, state: 'HELD', slot: slot(), vehicleId: vehicle.id,
    holdExpiresAt: active(300_000), settlement: { ...amount, state: 'PENDING' } };
}

test('Selecting a connector, power and slot reviews the flat rate and holds only the displayed version', async () => {
  const fast = slot();
  const slow = { ...fast, id: 'slot-2', chargerId: 'charger-2', connector: 'Type-2', powerKw: 7.4,
    feePaise: 3000, benefitPaise: 500, ratePaisePerKwh: 1800 };
  const short = { ...fast, id: 'slot-3', chargerId: 'charger-3', feePaise: 2500,
    endsAt: new Date(Date.parse(fast.startsAt) + 1_800_000).toISOString() };
  const { employee, requests } = await employeeFor(request => {
    if (request.path.includes('/ev/slots?')) return { slots: [fast, slow, short], asOf: active(0) };
    if (request.path.endsWith('/ev/reservations')) return request.method === 'POST' ? held() : { reservations: [held()] };
    return pilot(request);
  });
  await render(<Services employee={employee} panel="parking" close={close} />);
  await press('EV charging');
  await press('Power, All power levels');
  await press('Choose power, 7.4 kW');
  absent('Choose power, 50 kW');
  await press(/Type-2 · 7.4 kW · .* IST$/);
  expect(screen.getByText('₹30')).toBeTruthy();
  expect(screen.getByText('−₹5')).toBeTruthy();
  absent('Billing, Pay per kWh');
  await press('Connector, All connectors');
  await press('Choose connector, CCS2');
  expect(screen.queryByText('₹30')).toBeNull();
  await press('Hold charging slot');
  expect(posts(requests)).toHaveLength(0);
  await press('Duration, All durations');
  await press('Choose duration, 30 min');
  await press(/CCS2 · 50 kW · .* IST$/);
  expect(screen.getByText('₹25')).toBeTruthy();
  await press('Duration, 30 min');
  await press('Choose duration, 60 min');
  await press(/CCS2 · 50 kW · .* IST$/);
  expect(screen.getByText('Flat rate per slot')).toBeTruthy();
  expect(screen.getByText('₹50')).toBeTruthy();
  await press('Hold charging slot');
  await button('Review charging payment');
  absent('Confirm charging');
  expect(posts(requests).map(row => JSON.parse(row.body!))).toEqual([
    { slotId: fast.id, vehicleId: vehicle.id, expectedVersion: fast.version },
  ]);
});

test('UPI payment must settle before confirmation, then meter, interruption and stop use fresh service versions', async () => {
  let row = held();
  const actions: string[] = [];
  const attempt = { method: 'UPI', amountPaise: 5000, attemptId: 'attempt-1' } as const;
  let intent: Output<'getPaymentIntent'> = {
    obligationId: amount.obligationId, sourceType: 'EV', sourceId: row.id,
    grossPaise: 5000, discountPaise: 0, benefitPaise: 0, cashDuePaise: 5000, status: 'OPEN', version: 1,
  };
  const { employee, requests, pending } = await employeeFor(request => {
    const { path } = request;
    if (path.endsWith('/ev/reservations')) return { reservations: [row] };
    if (path.endsWith('/ev/reservations/' + row.id)) return row;
    if (path.includes('/payment-activity?')) return { items: [] };
    if (path.endsWith('/payment-intents') || path.endsWith('/payment-intents/original')) return intent;
    if (path.endsWith('/methods')) return { version: 1, methods: [{ method: 'UPI', flow: 'REDIRECT' }] };
    if (path.endsWith('/attempts')) {
      intent = { ...intent, version: 3, status: 'CONFIRMED', receiptId: paid.receiptId, latestAttempt: { ...attempt, status: 'CAPTURED' } };
      return { obligationId: amount.obligationId, version: 2, attempt: { ...attempt, status: 'PENDING' }, flow: 'REDIRECT' };
    }
    if (path.endsWith('/confirmation')) {
      row = { ...row, version: row.version + 1, state: 'CONFIRMED' };
      return row;
    }
    if (path.endsWith('/reconciliation')) {
      const { action } = JSON.parse(request.body!);
      actions.push(action);
      row = { ...row, version: row.version + 1,
        state: action === 'STOP' ? 'COMPLETED' : action === 'INTERRUPT' ? 'INTERRUPTED' : 'CHARGING',
        reading: { providerSessionId: 'pilot', meterId: 'meter-a', startWh: 2000,
          latestWh: 2000 + actions.length * 1000, asOf: active(0) } };
      return row;
    }
    return pilot(request);
  });
  await render(<Services employee={employee} panel="parking" close={close} />);
  await press('Reservations');
  await press('Review charging payment');
  await press('Review payment');
  await fireEvent.press(await screen.findByRole('radio', { name: 'UPI' }));
  await press('Simulate payment · ₹50');
  expect(await screen.findByText('Payment confirmed')).toBeTruthy();
  await press('Back to charging');
  await button('Refresh reservations');
  absent('Confirm charging');
  row = { ...row, settlement: paid, version: 2 };
  await press('Refresh reservations');
  await press('Confirm charging');
  await press('Start test charging');
  await press('Update meter');
  expect(await screen.findByText('2 kWh')).toBeTruthy();
  await press('Simulate interruption');
  await button('Resume test charging');
  absent('Update meter');
  await press('Resume test charging');
  await press('Stop charging');
  await press('Confirm stop');
  expect(await screen.findByText('EV charging · Completed')).toBeTruthy();
  expect(screen.getByText('Prepaid · ₹50')).toBeTruthy();
  expect(screen.getByText('5 kWh')).toBeTruthy();
  expect(screen.getByText('receipt-21')).toBeTruthy();
  absent('Review charging payment');
  absent('Start test charging');
  expect(actions).toEqual(['START', 'READ', 'INTERRUPT', 'RESUME', 'STOP']);
  expect(posts(requests).filter(request => request.path.endsWith('/attempts'))).toHaveLength(1);
  expect(posts(requests).every(request => request.resource === 'parking-a')).toBe(true);
  expect(posts(requests).filter(request => request.path.endsWith('/reconciliation'))
    .map(request => JSON.parse(request.body!).expectedVersion)).toEqual([3, 4, 5, 6, 7]);
  expect(pending.size).toBe(0);
});

test('Expired and stale holds never issue a payment or a charger command', async () => {
  const reservation = held();
  const expired = { ...reservation, state: 'EXPIRED' };
  const { employee, requests } = await employeeFor(request => {
    if (request.path.endsWith('/ev/reservations')) return { reservations: [reservation] };
    if (request.path.endsWith('/ev/reservations/' + reservation.id)) return expired;
    return pilot(request);
  });
  await render(<Services employee={employee} panel="parking" close={close} />);
  await press('Reservations');
  await press('Review charging payment');
  expect(await screen.findByText(/payment status has changed/)).toBeTruthy();
  await press('View current status');
  expect(await screen.findByText('EV charging · Expired')).toBeTruthy();
  absent('Review charging payment');
  absent('Confirm charging');
  absent('Start test charging');
  expect(posts(requests)).toHaveLength(0);
});

test('Parking waits out a pending debit, checks the same obligation and blocks payment after a late receipt', async () => {
  let row: Session = { ...parked, state: 'EXIT_AUTHORISED', settlement: { ...amount, state: 'PENDING' } };
  const { employee, requests } = await employeeFor(request => {
    if (request.path.endsWith('/parking/sessions')) return { sessions: [row] };
    if (request.path.endsWith('/parking/sessions/' + row.id)) return row;
    return pilot(request);
  });
  await render(<Services employee={employee} panel="parking" close={close} />);
  expect(await screen.findByText(/Waiting for settlement/)).toBeTruthy();
  absent('Review parking payment');
  row = { ...row, settlement: { ...amount, state: 'REQUESTED' } };
  await press('Refresh parking');
  await button('Review parking payment');
  row = { ...row, state: 'EXITED', settlement: paid };
  await press('Review parking payment');
  await press('View current status');
  expect(await screen.findByText('receipt-21')).toBeTruthy();
  absent('Review parking payment');
  expect(posts(requests)).toHaveLength(0);
});

function metered(): Reservation {
  return {
    ...held(), slot: { ...slot(), ratePaisePerKwh: 2500 }, billing: 'METERED',
    settlement: { state: 'UNPRICED', obligationId: amount.obligationId },
  };
}

const reading = (latestWh: number, runningPaise: number) => ({
  providerSessionId: 'metered-session', meterId: 'meter-a', startWh: 2000, latestWh, runningPaise, asOf: active(0),
});

test('Metered charging confirms before payment and only the final reading opens UPI on the original obligation', async () => {
  let row = metered();
  const invoice = { obligationId: amount.obligationId, feePaise: 3125, benefitPaise: 0, cashPaise: 3125 };
  const attempt = { method: 'UPI', amountPaise: 3125, attemptId: 'attempt-metered' } as const;
  let intent: Output<'getPaymentIntent'> = {
    obligationId: amount.obligationId, sourceType: 'EV', sourceId: row.id,
    grossPaise: 3125, discountPaise: 0, benefitPaise: 0, cashDuePaise: 3125, status: 'OPEN', version: 1,
  };
  const { employee, requests } = await employeeFor(request => {
    const { path, method } = request;
    if (path.includes('/ev/slots?')) return { slots: [row.slot], asOf: active(0) };
    if (path.endsWith('/ev/reservations')) return method === 'POST' ? row : { reservations: [row] };
    if (path.endsWith('/ev/reservations/' + row.id)) return row;
    if (path.endsWith('/confirmation')) {
      row = { ...row, version: 2, state: 'CONFIRMED' };
      return row;
    }
    if (path.endsWith('/reconciliation')) {
      const { action } = JSON.parse(request.body!);
      row = { ...row, version: row.version + 1, state: 'CHARGING',
        reading: action === 'START' ? reading(2000, 0) : reading(3000, 2500) };
      return row;
    }
    if (path.includes('/payment-activity?')) return { items: [] };
    if (path.endsWith('/payment-intents') || path.endsWith('/payment-intents/original')) return intent;
    if (path.endsWith('/methods')) return { version: 1, methods: [{ method: 'UPI', flow: 'REDIRECT' }] };
    if (path.endsWith('/attempts')) {
      intent = { ...intent, version: 3, status: 'CONFIRMED', receiptId: 'paid-metered',
        latestAttempt: { ...attempt, status: 'CAPTURED' } };
      row = { ...row, version: 6, settlement: { ...invoice, state: 'SETTLED', receiptId: 'paid-metered' } };
      return { obligationId: amount.obligationId, version: 2, attempt: { ...attempt, status: 'PENDING' }, flow: 'REDIRECT' };
    }
    return pilot(request);
  });
  await render(<Services employee={employee} panel="parking" close={close} />);
  await press('EV charging');
  await press(/CCS2 · 50 kW · .* IST$/);
  expect(screen.getByText('Flat rate per slot')).toBeTruthy();
  await press('Billing, Pay per kWh');
  expect(screen.getByText('₹25 / kWh')).toBeTruthy();
  expect(screen.queryByText('₹50')).toBeNull();
  await press('Hold charging slot');
  await button('Confirm charging');
  absent('Review charging payment');
  expect(JSON.parse(posts(requests)[0].body!)).toEqual({
    vehicleId: vehicle.id, slotId: row.slotId, expectedVersion: row.slot?.version, billing: 'METERED',
  });
  await press('Confirm charging');
  await press('Start test charging');
  await press('Update meter');
  expect(await screen.findByText('Cost so far · ₹25')).toBeTruthy();
  absent('Review charging payment');
  expect(requests.every(request => !request.path.includes('/payment-'))).toBe(true);
  // The attendant has now stopped charging. The old hold deadline no longer governs settlement.
  row = { ...row, state: 'COMPLETED', version: 5, holdExpiresAt: active(-1_000),
    reading: reading(3250, 3125), settlement: { ...invoice, state: 'PENDING' } };
  await press('Refresh reservations');
  expect(await screen.findByText('1.25 kWh')).toBeTruthy();
  expect(screen.getByText('Amount due')).toBeTruthy();
  expect(screen.queryByText('Total paid')).toBeNull();
  absent('Stop charging');
  await press('Review charging payment');
  await press('Review payment');
  await fireEvent.press(await screen.findByRole('radio', { name: 'UPI' }));
  await press('Simulate payment · ₹31.25');
  expect(await screen.findByText('Payment confirmed')).toBeTruthy();
  await press('Back to charging');
  expect(await screen.findByText('Paid · ₹31.25')).toBeTruthy();
  expect(screen.getByText('paid-metered')).toBeTruthy();
  absent('Review charging payment');
  expect(posts(requests).filter(call => call.path.includes('/payment-intents')).map(call => call.path)).toEqual([
    '/api/v1/payment-intents', '/api/v1/payment-intents/original/attempts',
  ]);
  expect(posts(requests).every(call => call.resource === 'parking-a')).toBe(true);
});

test('Incomplete meter evidence cannot fund a session. A changed invoice is rechecked before checkout', async () => {
  let row: Reservation = { ...metered(), state: 'COMPLETED',
    settlement: { ...amount, state: 'PENDING' } };
  const { employee, requests } = await employeeFor(request => {
    if (request.path.endsWith('/ev/reservations')) return { reservations: [row] };
    if (request.path.endsWith('/ev/reservations/' + row.id)) return row;
    return pilot(request);
  });
  await render(<Services employee={employee} panel="parking" close={close} />);
  await press('Reservations');
  expect(await screen.findByText(/Waiting for a verified final charge/)).toBeTruthy();
  absent('Review charging payment');
  // A complete meter still cannot authorise a prepaid benefit on a metered bill.
  row = { ...row, reading: reading(4000, 5000),
    settlement: { ...amount, state: 'PENDING', benefitPaise: 1000, cashPaise: 4000 } };
  await press('Refresh reservations');
  expect(await screen.findByText('2 kWh')).toBeTruthy();
  expect(screen.getByText(/Waiting for a verified final charge/)).toBeTruthy();
  absent('Review charging payment');
  expect(screen.queryByText('−₹10')).toBeNull();
  expect(screen.queryByText('₹40')).toBeNull();
  row = { ...row, settlement: { ...amount, state: 'PENDING' } };
  await press('Refresh reservations');
  await button('Review charging payment');
  expect(screen.getByText('Fee')).toBeTruthy();
  expect(screen.getByText('Amount due')).toBeTruthy();
  expect(screen.getAllByText('₹50')).toHaveLength(2);
  expect(screen.queryByText('Total paid')).toBeNull();
  row = { ...row, settlement: { ...amount, state: 'PENDING', obligationId: 'unrelated' } };
  await press('Review charging payment');
  expect(await screen.findByText(/payment status has changed/)).toBeTruthy();
  expect(requests.every(request => !request.path.includes('/payment-'))).toBe(true);
  expect(posts(requests)).toHaveLength(0);
});
