import { operations } from '@rmz/contracts';
import type { Page } from 'playwright/test';
import { expect, test } from '../world.ts';
import { button, click, pay, receipt, visible } from './actions.ts';

test.use({ members: true });

async function review(page: Page, category: string, name: string) {
  await click(page, 'Book');
  await click(page, category);
  const choice = button(page, new RegExp('^Review booking for ' + name));
  await expect(choice).toBeEnabled();
  const selected = await choice.getAttribute('aria-label');
  await choice.click();
  await visible(page, '1 open');
  return selected;
}

async function compete(page: Page) {
  const op = operations.createBookingHold;
  const [response] = await Promise.all([
    page.waitForResponse(r => r.request().method() === op.method && r.url().endsWith('/_pilot/customer' + op.path)),
    click(page, 'Simulate booking'),
  ]);
  const request = op.input.parse(response.request().postDataJSON());
  return { page, request, response };
}

for (const [group, name, price] of [
  ['Courts', 'Badminton court', 20_000], ['Lockers', 'Locker L12', 0], ['Rooms', 'Amaltas', 0],
] as const) {
  test('Two employees compete for one ' + name + ' and only the winner can cancel @phone', async ({ world }) => {
    const { page: first, ctx } = await world.login('customer');
    const admin = await world.admin();
    const second = await world.employee(admin);
    const member = await world.context(second, 'customer');
    expect(member.authorities[0].principal).not.toBe(ctx.authorities[0].principal);
    const pages = [first, second];
    const [a, b] = await Promise.all(pages.map(page => review(page, group, name)));
    expect(a).toBeTruthy();
    expect(b).toBe(a);
    world.expectHTTP(pages, 409, /^\/_pilot\/customer\/api\/v1\/booking-holds$/);
    const attempts = await Promise.all(pages.map(compete));
    attempts.sort((x, y) => x.response.status() - y.response.status());
    expect(attempts.map(item => item.response.status())).toEqual([200, 409]);
    const [winner, loser] = attempts;
    expect(winner.request.slotId).toBe(loser.request.slotId);
    expect(winner.request.bookingId).not.toBe(loser.request.bookingId);
    const hold = operations.createBookingHold.output.parse(await winner.response.json());
    expect(hold).toMatchObject({ bookingId: winner.request.bookingId, slotId: winner.request.slotId, pricePaise: price });
    await visible(loser.page, /This action is no longer available/);
    await expect(button(loser.page, 'Choose payment and benefits')).toHaveCount(0);
    if (price) {
      const discount = winner.page === first ? price / 5 : 0;
      const obligation = await pay(winner.page, 'BOOKING', hold.bookingId, price - discount, discount);
      const captures = await world.db.inspect('payments-and-finance').query(
        `SELECT (envelope->'data'->>'amountPaise')::int AS amount FROM outbox_events WHERE tenant_id='headrun'
          AND campus_id='headrun-pilot' AND event_type='payment.captured' AND envelope->'data'->>'obligationId'=$1`,
        [obligation]);
      expect(captures.rows).toEqual([{ amount: price - discount }]);
    }
    await visible(winner.page, 'Booking · Confirmed');
    const db = world.db.inspect('bookings');
    const reservations = await db.query(
      `SELECT booking_id, member_id, state FROM booking_reservations WHERE tenant_id='headrun'
        AND campus_id='headrun-pilot' AND tower_id='tower-a' AND slot_id=$1`, [hold.slotId]);
    const principal = (winner.page === first ? ctx : member).authorities[0].principal;
    expect(reservations.rows).toEqual([{ booking_id: hold.bookingId, member_id: principal, state: 'CONFIRMED' }]);
    // Re-enter through Today. The winning account should have one live
    // shortcut for this booking and keep access to its pass and test SOS.
    await winner.page.reload();
    await expect(button(winner.page, 'Show pass')).toBeVisible();
    await expect(button(winner.page, 'Send test SOS')).toBeVisible();
    const card = button(winner.page, new RegExp(', ' + name + '.*Confirmed$'));
    await expect(card).toHaveCount(1);
    await card.click();
    await visible(winner.page, 'Booking · Confirmed');
    await click(winner.page, 'Cancel booking');
    const cancelled = await receipt(winner.page, 'customer', 'cancelBooking', 'Confirm cancellation', hold.bookingId);
    expect(cancelled).toMatchObject({ bookingId: hold.bookingId, state: 'CANCELLED' });
    await visible(winner.page, 'Booking · Cancelled');
    const occupied = await db.query(
      `SELECT unit_ordinal FROM booking_occupied_units WHERE tenant_id='headrun' AND campus_id='headrun-pilot'
        AND tower_id='tower-a' AND slot_id=$1`, [hold.slotId]);
    expect(occupied.rows).toEqual([]);
  });
}

test.describe('Booking expiry and recovery', () => {
  test.use({ shortHolds: true });

  test('Late discounted capture is refunded once after the court is reallocated @phone', async ({ world }) => {
    const { page: first } = await world.login('customer');
    const second = await world.employee(await world.admin());
    const [a, b] = await Promise.all([first, second].map(page => review(page, 'Courts', 'Badminton court')));
    expect(a).toBe(b);
    const held = await receipt(first, 'customer', 'createBookingHold', 'Simulate booking');
    await click(first, 'Choose payment and benefits');
    await first.getByRole('radio', { name: /^20% off · 5 left/ }).click();
    const intent = await receipt(first, 'customer', 'createPaymentIntent', 'Review payment');
    expect(intent).toMatchObject({ sourceType: 'BOOKING', sourceId: held.bookingId, grossPaise: 20000,
      discountPaise: 4000, cashDuePaise: 16000 });
    const obligation = intent.obligationId;
    await world.scenario('payment', obligation, 'PENDING');
    await first.getByRole('radio', { name: 'Credit or debit card' }).click();
    const payment = await receipt(first, 'customer', 'startPaymentAttempt', 'Simulate payment · ₹160', obligation);
    expect(payment.attempt.status).toBe('PENDING');
    await visible(first, 'Checking payment');
    await visible(first, 'Badminton court · Held');
    const expiry = Date.parse(held.expiresAt);
    expect(Date.now()).toBeLessThan(expiry);
    await expect.poll(() => Date.now(), { timeout: 25_000, intervals: [200, 500] }).toBeGreaterThanOrEqual(expiry);
    const current = await receipt(second, 'customer', 'createBookingHold', 'Simulate booking');
    expect(current.slotId).toBe(held.slotId);
    expect(current.bookingId).not.toBe(held.bookingId);
    await pay(second, 'BOOKING', current.bookingId, 20_000);
    await visible(second, 'Booking · Confirmed');
    await world.scenario('payment', obligation, 'CAPTURED');
    await first.bringToFront();
    await visible(first, 'Hold window ended. Refresh to check the outcome.');
    await click(first, 'Payments and refunds');
    const reversed = await receipt(first, 'customer', 'getPaymentIntent', () =>
      click(first, new RegExp('^Booking · ₹160, .*' + obligation.slice(-8) + '$')), obligation);
    expect(reversed).toMatchObject({ sourceId: held.bookingId, status: 'REVERSED',
      latestAttempt: { attemptId: payment.attempt.attemptId, status: 'CAPTURED' } });
    await visible(first, 'Badminton court · Hold expired');
    await visible(first, '₹160 refunded');
    await click(first, 'Check status');
    await visible(first, '₹160 refunded');
    const payments = world.db.inspect('payments-and-finance');
    const refunds = await payments.query(
      `SELECT status, cash_paise::int AS amount, attempt_id FROM payment_refunds WHERE tenant_id='headrun'
        AND campus_id='headrun-pilot' AND obligation_id=$1`, [obligation]);
    expect(refunds.rows).toEqual([{ status: 'REVERSED', amount: 16000, attempt_id: payment.attempt.attemptId }]);
    const benefits = await payments.query(
      `SELECT allocated_uses::int AS allocated_uses FROM finance_vouchers WHERE tenant_id='headrun' AND campus_id='headrun-pilot'
        AND beneficiary_id='pilot-employee' AND schedule_id='pilot-welcome-booking-20'`);
    expect(benefits.rows).toEqual([{ allocated_uses: 0 }]);
    const bookings = await world.db.inspect('bookings').query(
      `SELECT booking_id, state FROM booking_reservations WHERE tenant_id='headrun' AND campus_id='headrun-pilot'
        AND slot_id=$1 ORDER BY state`, [held.slotId]);
    expect(bookings.rows).toEqual([
      { booking_id: current.bookingId, state: 'CONFIRMED' },
      { booking_id: held.bookingId, state: 'EXPIRED' },
    ]);
  });
});

test.describe('Wellness reservations', () => {
  test.use({ lastClass: true });

  async function wellness(page: Page, kind: 'CLASS' | 'SHOWER') {
    const slots = await receipt(page, 'customer', 'listBookingSlots', 'Book');
    const yoga = kind === 'CLASS';
    const option = slots.items.find(slot => slot.kind === kind && slot.remaining === 1 &&
      slot.resourceId === (yoga ? 'studio-a' : 'shower-step-free') &&
      Date.parse(slot.startsAt) > Date.now() + 5 * 60_000);
    if (!option) throw new Error('A future single-place ' + kind + ' slot is required');
    expect(option.availability).toBe('PUBLISHED');
    await click(page, yoga ? 'Classes' : 'Showers');
    const day = new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata', weekday: 'long', month: 'short', day: 'numeric',
    }).format(new Date(option.startsAt));
    const current = button(page, /^Choose date · /);
    await expect(current).toBeVisible();
    if (await current.getAttribute('aria-label') !== 'Choose date · ' + day) {
      await current.click();
      await click(page, day);
    }
    if (yoga) {
      await click(page, /^Review booking for Morning yoga on /);
    } else {
      const time = new Intl.DateTimeFormat('en-IN', {
        timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false,
      });
      const start = time.format(new Date(option.startsAt));
      await click(page, start);
      const shower = page.getByRole('radiogroup', { name: 'Shower type' });
      await shower.getByRole('radio', { name: 'Standard shower' }).click();
      const accessible = shower.getByRole('radio', { name: 'Step-free shower' });
      await accessible.click();
      await expect(accessible).toBeChecked();
      await click(page, 'Review ' + start + ' – ' + time.format(new Date(option.endsAt)));
    }
    await visible(page, '1 open');
    return option;
  }

  test('Two employees race for the last paid yoga place and one payment is captured @phone', async ({ world }) => {
    const { page: first, ctx } = await world.login('customer');
    const second = await world.employee(await world.admin());
    const member = await world.context(second, 'customer');
    expect(member.authorities[0].principal).not.toBe(ctx.authorities[0].principal);
    const pages = [first, second];
    const [slot, other] = await Promise.all(pages.map(page => wellness(page, 'CLASS')));
    expect(slot).toEqual(other);
    expect(slot).toMatchObject({ kind: 'CLASS', label: 'Morning yoga', pricePaise: 10_000, remaining: 1 });
    world.expectHTTP(pages, 409, /^\/_pilot\/customer\/api\/v1\/booking-holds$/);
    const attempts = await Promise.all(pages.map(compete));
    attempts.sort((x, y) => x.response.status() - y.response.status());
    expect(attempts.map(action => action.request.slotId)).toEqual([slot.slotId, slot.slotId]);
    expect(attempts.map(action => action.response.status())).toEqual([200, 409]);
    const [winner, loser] = attempts;
    await visible(loser.page, /This action is no longer available/);
    await expect(button(loser.page, 'Choose payment and benefits')).toHaveCount(0);
    const hold = operations.createBookingHold.output.parse(await winner.response.json());
    expect(hold).toMatchObject({ bookingId: winner.request.bookingId, slotId: slot.slotId, kind: 'CLASS' });
    const saving = winner.page === first ? 2_000 : 0;
    const obligation = await pay(winner.page, 'BOOKING', hold.bookingId, slot.pricePaise - saving, saving);
    await visible(winner.page, 'Booking · Confirmed');
    const captured = await world.db.inspect('payments-and-finance').query(
      `SELECT (envelope->'data'->>'amountPaise')::int AS amount FROM outbox_events WHERE tenant_id='headrun'
        AND campus_id='headrun-pilot' AND event_type='payment.captured' AND envelope->'data'->>'obligationId'=$1`,
      [obligation]);
    expect(captured.rows).toEqual([{ amount: slot.pricePaise - saving }]);
    const bookings = await world.db.inspect('bookings').query(
      `SELECT booking_id, member_id, state FROM booking_reservations WHERE tenant_id='headrun'
        AND campus_id='headrun-pilot' AND tower_id='tower-a' AND slot_id=$1`, [slot.slotId]);
    expect(bookings.rows).toEqual([{ booking_id: hold.bookingId, state: 'CONFIRMED',
      member_id: (winner.page === first ? ctx : member).authorities[0].principal }]);
  });

  test('A step-free shower booking appears in the tower and releases its slot on cancellation @portrait', async ({ world }) => {
    const { page } = await world.login('customer');
    const slot = await wellness(page, 'SHOWER');
    expect(Date.parse(slot.endsAt) - Date.parse(slot.startsAt)).toBe(15 * 60_000);
    const hold = await receipt(page, 'customer', 'createBookingHold', 'Simulate booking');
    expect(hold).toMatchObject({ kind: 'SHOWER', slotId: slot.slotId, resourceId: 'shower-step-free', pricePaise: 0 });
    await visible(page, 'Booking · Confirmed');
    await expect(button(page, 'Choose payment and benefits')).toHaveCount(0);
    const { page: lobby } = await world.login('front-office', { duty: 'Lobby manager' });
    await visible(lobby, 'headrun-pilot · headrun · tower-a');
    await visible(lobby, 'Step-free shower');
    await click(page, 'Cancel booking');
    expect(await receipt(page, 'customer', 'cancelBooking', 'Confirm cancellation', hold.bookingId))
      .toMatchObject({ bookingId: hold.bookingId, slotId: slot.slotId, state: 'CANCELLED' });
    await visible(page, 'Booking · Cancelled');
    const tower = await receipt(lobby, 'front-office', 'listTowerBookings', 'Refresh', 'tower-a');
    expect(tower.items.some(item => item.bookingId === hold.bookingId)).toBe(false);
    await expect(lobby.getByText('Step-free shower', { exact: true })).toHaveCount(0);
    const occupied = await world.db.inspect('bookings').query(
      `SELECT unit_ordinal FROM booking_occupied_units WHERE tenant_id='headrun' AND campus_id='headrun-pilot'
        AND tower_id='tower-a' AND slot_id=$1`, [slot.slotId]);
    expect(occupied.rows).toEqual([]);
  });
});
