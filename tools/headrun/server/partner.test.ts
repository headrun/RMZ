import assert from 'node:assert/strict';
import { test } from 'node:test';
import { operations, type OperationName, type Output } from '@rmz/contracts';
import type { Page } from 'playwright';
import { staffResult } from '../staff/contracts.ts';
import { withMemberBrowser } from './members-fixture.ts';

const click = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: true }).click();
const visible = (page: Page, text: string) => page.getByText(text, { exact: true }).waitFor();
const ist = (minutes: number) => new Date(Date.now() + (330 + minutes) * 60_000).toISOString().slice(0, 16);

// Observe the real browser request and response. Commands originate only from
// a verified employee's Customer screen or their separately assigned Partner role.
async function perform<K extends OperationName>(page: Page, portal: 'customer' | 'partner', label: string,
  name: K, resource = ''): Promise<Output<K>> {
  const op = operations[name];
  const path = '/_pilot/' + portal + op.path.replace(/\{(id|type)\}/, encodeURIComponent(resource));
  const [response] = await Promise.all([
    page.waitForResponse(r => r.request().method() === op.method && new URL(r.url()).pathname === path),
    click(page, label),
  ]);
  assert.equal(response.status(), 200, name + ' HTTP ' + response.status());
  const result = op.output.safeParse(await response.json());
  assert(result.success, name + ' returned an invalid receipt');
  return result.data as Output<K>;
}

async function checkout(page: Page, kind: 'EVENT' | 'FOOD', id: string, amount: number) {
  await click(page, kind === 'FOOD' ? 'Choose payment and benefits' : 'Choose payment method');
  const intent = await perform(page, 'customer', 'Review payment', 'createPaymentIntent');
  assert(intent.sourceType === kind && intent.sourceId === id && intent.cashDuePaise === amount);
  await page.getByRole('radio', { name: 'Credit or debit card' }).click();
  const paid = await perform(page, 'customer', 'Simulate payment · ₹' + amount / 100, 'startPaymentAttempt', intent.obligationId);
  assert(paid.obligationId === intent.obligationId && paid.attempt.method === 'CARD');
  await page.getByRole('dialog').getByText('Payment complete', { exact: true }).waitFor();
  await click(page, kind === 'FOOD' ? 'Back to order' : 'Back to registration');
}

test('Named partners publish an offer and paid event, collect one order and reconcile admission and daily sales',
  { timeout: 300_000 }, async () => {
    await withMemberBrowser({ port: 38205, slugs: ['admin', 'customer', 'partner'] },
      async ({ origin, open, admin, employee, context, requestCode, fillSecret, freshMfa, db }) => {
        const site = await admin();
        const counterEmail = 'pilot-cashier@headrun.com';
        const eventsEmail = 'pilot-organiser@headrun.com';
        const attendee = await employee(site, counterEmail);
        const diner = await employee(site, eventsEmail);
        await site.bringToFront();
        await click(site, 'Open duty roster');

        async function partner(personal: Page, email: string, role: 'outlet' | 'organiser') {
          const member = await context(personal, 'customer');
          assert(member.member);
          const resource = role + '-a';
          const slot = 'pilot-' + role + '-' + resource;
          await site.bringToFront();
          await site.getByLabel('Duty station').selectOption(slot);
          await site.getByLabel('Verified employee').selectOption({ label: member.member.displayName });
          await click(site, 'Review assignment');
          await freshMfa(site.getByLabel('Fresh authenticator code'));
          const [response] = await Promise.all([
            site.waitForResponse(r => r.url() === origin + '/_auth/admin/staff' && r.request().method() === 'POST'),
            click(site, 'Confirm assignment'),
          ]);
          assert.equal(response.status(), 200, role + ' assignment');
          const result = staffResult.safeParse(await response.json());
          assert(result.success && result.data.slotId === slot && result.data.action === 'ASSIGN');
          await site.getByText('Duty assigned.').waitFor();

          const page = await open('partner');
          await fillSecret(page.getByLabel('Email code'), await requestCode(page, 'partner', email));
          const [verified] = await Promise.all([
            page.waitForResponse(origin + '/_auth/partner/verify'), click(page, 'Verify and sign in'),
          ]);
          assert.equal(verified.status(), 200, role + ' sign-in');
          await page.getByRole('button', { name: role === 'outlet' ? 'Orders' : 'Events', exact: true }).waitFor();
          const duty = await context(page, 'partner');
          const [actor] = duty.authorities;
          assert(duty.authorities.length === 1 && actor.role === role && actor.resource === resource &&
            actor.principal === member.authorities[0].principal && actor.shiftId && actor.grantVersion === result.data.revision &&
            actor.sessionId !== member.sessionId);
          assert.equal(await page.getByRole('navigation', { name: 'Partner assignment' }).count(), 0);
          assert.equal(await page.getByRole('button', {
            name: role === 'outlet' ? /^(Events|Admissions|Create event)$/ : /^(Orders|Offers|Sales)$/,
          }).count(), 0);
          return { page, actor };
        }

        const { page: counter, actor: cashier } = await partner(attendee, counterEmail, 'outlet');
        const { page: organiser, actor: host } = await partner(diner, eventsEmail, 'organiser');
        assert(cashier.principal !== host.principal && cashier.shiftId !== host.shiftId);
        const title = 'Courtyard lunch special';
        const terms = 'One complimentary side with a lunch bowl.';
        await click(counter, 'Offers');
        await counter.getByLabel('Offer title').fill(title);
        await counter.getByLabel('Offer terms').fill(terms);
        await counter.getByLabel('Starts').fill(ist(-5));
        await counter.getByLabel('Ends').fill(ist(90));
        await click(counter, 'Preview offer');
        await click(counter, 'Schedule offer');
        await visible(counter, 'Offer is live.');
        await diner.getByRole('tab', { name: 'Campus', exact: true }).click();
        await click(diner, 'Food & shops');
        await click(diner, /^Shops & offers,/);
        await click(diner, 'View offer · ' + title);
        await visible(diner, terms);
        await click(counter, 'Withdraw offer');
        await visible(counter, 'Offer withdrawn.');

        await diner.reload();
        await click(diner, 'Food');
        await click(diner, 'View menu for Courtyard Café');
        await click(diner, 'Add one Garden thali');
        await click(diner, 'Review order · ₹200');
        const order = await perform(diner, 'customer', 'Simulate order · ₹200', 'placeFoodOrder');
        assert(order.outletId === 'outlet-a' && order.fulfilment === 'PICKUP');
        await checkout(diner, 'FOOD', order.orderId, 20_000);
        await diner.getByRole('dialog').getByText('Ready for pickup', { exact: true }).waitFor();
        const queue = await perform(counter, 'partner', 'Orders', 'listOutletOrders', 'outlet-a');
        assert(!queue.nextCursor && queue.items.every(item =>
          item.outletId === 'outlet-a' && item.status === 'READY' && !item.reviewOpen));
        await click(counter, 'Verify pickup for ' + order.orderId);
        await click(diner, 'Show pickup code');
        const code = await diner.getByRole('dialog').getByText(/^\d{6}$/).innerText();
        await fillSecret(counter.getByLabel('Pickup code for ' + order.orderId), code);
        const pickup = await perform(counter, 'partner', 'Confirm pickup', 'redeemFoodPickup', order.orderId);
        assert(pickup.orderId === order.orderId && pickup.status === 'COLLECTED');
        await visible(counter, 'Collected');
        await diner.bringToFront();
        await diner.getByRole('dialog').getByText('Collected', { exact: true }).first().waitFor();
        const collection = await db.inspect('food-ordering').query(`SELECT status, collection_operation_id IS NOT NULL AS redeemed,
          code_key_id IS NULL AND code_expires_at IS NULL AS cleared FROM food_orders
          WHERE tenant_id='headrun' AND campus_id='headrun-pilot' AND outlet_id=$1 AND order_id=$2
            AND channel='EMPLOYEE' AND customer_id=$3 AND fulfilment='PICKUP'`,
        [cashier.resource, order.orderId, host.principal]);
        assert.deepEqual(collection.rows, [{ status: 'COLLECTED', redeemed: true, cleared: true }]);
        const sales = await perform(counter, 'partner', 'Sales', 'getScopedReport', 'OUTLET_DAILY');
        // The pilot also starts with a funded desk delivery. Compare this
        // day's whole accepted queue with the finance snapshot.
        const accepted = queue.items.filter(item =>
          new Date(Date.parse(item.createdAt) + 330 * 60_000).toISOString().slice(0, 10) === sales.day);
        assert(accepted.some(item => item.orderId === order.orderId && item.grossPaise === 20_000));
        assert(sales.freshness === 'CURRENT' && sales.result.type === 'OUTLET_DAILY' &&
          sales.result.orders === accepted.length &&
          sales.result.salesPaise === accepted.reduce((sum, item) => sum + item.grossPaise, 0));
        await visible(counter, 'Voucher redemptions');
        await click(counter, 'Payouts');
        await visible(counter, '2 days after fulfilment');

        const eventTitle = 'Courtyard craft class';
        await visible(organiser, 'Effective terms');
        await click(organiser, 'Create event');
        await organiser.getByLabel('Event name').fill(eventTitle);
        await organiser.getByLabel('Capacity').fill('12');
        await organiser.getByLabel('Ticket price').selectOption('paid');
        for (const [label, minutes] of Object.entries({
          'Sales open': -10, 'Sales close': 20, 'Doors open': -5, 'Doors close': 30, 'Event starts': 10, 'Event ends': 60,
        })) await organiser.getByLabel(label, { exact: true }).fill(ist(minutes));
        const event = await perform(organiser, 'partner', 'Publish event', 'createCampusEvent');
        assert(event.title === eventTitle && event.pricePaise === 15_000 && event.state === 'PUBLISHED');
        await visible(organiser, eventTitle + ' published.');
        const selection = organiser.getByRole('combobox', { name: 'Event', exact: true });
        await selection.getByRole('option', { name: eventTitle, exact: true }).waitFor({ state: 'attached' });
        assert.equal(await selection.inputValue(), event.id);

        await attendee.getByRole('tab', { name: 'Campus', exact: true }).click();
        await click(attendee, 'Events & community');
        await click(attendee, /^Events,/);
        await click(attendee, 'Review registration for ' + eventTitle);
        const ticket = await perform(attendee, 'customer', 'Hold ticket · ₹150', 'registerForEvent');
        assert(ticket.eventId === event.id && ticket.state === 'HELD');
        await checkout(attendee, 'EVENT', ticket.id, 15_000);
        await attendee.getByText('Registration · Confirmed', { exact: true }).waitFor();
        await click(organiser, 'Refresh bookings');
        await visible(organiser, ticket.id + ' · Confirmed');
        await organiser.getByText(/Payable ₹120 · Due/).waitFor();

        await click(organiser, 'Admissions');
        await organiser.getByRole('combobox', { name: 'Event at this entrance' }).selectOption(event.id);
        await click(attendee, 'Show campus pass');
        const image = await attendee.getByTestId('campus-pass-qr').screenshot();
        try {
          const [picker] = await Promise.all([organiser.waitForEvent('filechooser'), click(organiser, 'Read campus pass')]);
          await picker.setFiles({ name: 'pass.png', mimeType: 'image/png', buffer: image });
          await visible(organiser, 'Admitted. One entry confirmed.');
        } finally {
          image.fill(0);
        }
        // Observe the first read for the selected event in a fresh browser
        // session cache. A later conditional refresh could legitimately be 304.
        const [report] = await Promise.all([
          organiser.waitForResponse(response => {
            const url = new URL(response.url());
            return url.pathname === '/_pilot/partner/api/v1/reports/ORGANISER_SALES' &&
              url.searchParams.get('itemId') === event.id;
          }),
          organiser.reload().then(() => selection.selectOption(event.id)),
        ]);
        assert.equal(report.status(), 200, 'Organiser report');
        const daily = operations.getScopedReport.output.parse(await report.json());
        await visible(organiser, ticket.id + ' · Admitted');
        await visible(organiser, 'Event settlements');
        assert(daily.freshness === 'CURRENT' && daily.result.type === 'ORGANISER_SALES' &&
          daily.result.eventId === event.id && daily.result.bookings === 1 && daily.result.admissions === 1 &&
          daily.result.salesPaise === 15_000 && daily.result.settlements.length === 1 &&
          daily.result.settlements[0].payoutPaise === 12_000);
        const registration = await db.inspect('events').query(`SELECT state, funding FROM event_registrations
          WHERE tenant_id='headrun' AND campus_id='headrun-pilot' AND organiser_id=$1 AND event_id=$2
            AND registration_id=$3 AND person_id=$4 AND operator_id=$5 AND shift_id=$6 AND door_id='door-a'`,
        [host.resource, event.id, ticket.id, cashier.principal, host.principal, host.shiftId]);
        assert.deepEqual(registration.rows, [{ state: 'ADMITTED', funding: 'CONFIRMED' }]);
        const admission = await db.inspect('events').query(`SELECT count(*)::int AS entries FROM outbox_events
          WHERE tenant_id='headrun' AND campus_id='headrun-pilot' AND event_type='ticket.admitted'
          AND envelope->'data'->>'eventId'=$1`, [event.id]);
        assert.deepEqual(admission.rows, [{ entries: 1 }]);
      });
  });
