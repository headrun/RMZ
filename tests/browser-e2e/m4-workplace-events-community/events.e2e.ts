import { operations } from '@rmz/contracts';
import type { Page } from 'playwright/test';
import { expect, test, type MultiActorWorld } from '../world.ts';
import { button, campus, click, field, ist, pay, receipt, select, visible } from './actions.ts';

test.use({ members: true });

async function assignScanner(world: MultiActorWorld) {
  const admin = await world.admin();
  const email = 'synthetic-entrance@headrun.com';
  const member = await world.employee(admin, email);
  const ctx = await world.context(member, 'customer');
  await click(admin, 'Open duty roster');
  await admin.getByLabel('Duty station').selectOption('pilot-organiser-organiser-a');
  await admin.getByLabel('Verified employee').selectOption({ label: ctx.member!.displayName });
  await click(admin, 'Review assignment');
  await world.freshMfa(field(admin, 'Fresh authenticator code'));
  await click(admin, 'Confirm assignment');
  await visible(admin, 'Duty assigned. Roster refreshed.');
  const second = await world.login('partner', { email, device: 'phone' });
  expect(second.ctx.authorities).toHaveLength(1);
  expect(second.ctx.authorities[0]).toMatchObject({
    role: 'organiser', resource: 'organiser-a', principal: ctx.authorities[0].principal,
  });
  expect(second.ctx.eventEntrance).toBe('door-b');
  await expect(button(second.page, 'Orders')).toHaveCount(0);
  return second;
}

async function publish(page: Page, title: string, paid: boolean) {
  await click(page, 'Create event');
  await field(page, 'Event name').fill(title);
  await page.getByLabel('Capacity').fill('12');
  await page.getByLabel('Ticket price').selectOption(paid ? 'paid' : 'free');
  for (const [label, minutes] of Object.entries({
    'Sales open': -10, 'Sales close': 20, 'Doors open': -5, 'Doors close': 30, 'Event starts': 10, 'Event ends': 60,
  })) await field(page, label).fill(ist(minutes));
  const event = await receipt(page, 'partner', 'createCampusEvent', 'Publish event');
  expect(event).toMatchObject({ title, state: 'PUBLISHED', pricePaise: paid ? 15_000 : 0, doorIds: ['door-a', 'door-b'] });
  await visible(page, title + ' published.');
  await expect(select(page, 'Event')).toHaveValue(event.id);
  return event;
}

test('One paid campus QR at two staffed doors admits once with one settlement @desktop', async ({ world }) => {
  const { page: employee } = await world.login('customer');
  const second = await assignScanner(world);
  const first = await world.login('partner');
  expect(first.ctx.eventEntrance).toBe('door-a');
  expect(first.ctx.sessionId).not.toBe(second.ctx.sessionId);
  await click(first.page, 'Event organiser');
  await visible(first.page, 'Effective terms');
  await visible(first.page, '2 days after the event');
  const event = await publish(first.page, 'Courtyard watercolours', true);
  await campus(employee, 'Events & community', /^Events,/);
  await click(employee, 'Review registration for ' + event.title);
  const ticket = await receipt(employee, 'customer', 'registerForEvent', 'Hold ticket · ₹150');
  expect(ticket).toMatchObject({ eventId: event.id, state: 'HELD' });
  await pay(employee, 'EVENT', ticket.id, 15_000);
  await visible(employee, 'Registration · Confirmed');
  await click(first.page, 'Refresh bookings');
  await visible(first.page, ticket.id + ' · Confirmed');
  await visible(first.page, /Payable ₹120 · Due/);

  const doors = [first.page, second.page];
  const choosers = await Promise.all(doors.map(async (page, index) => {
    await click(page, 'Admissions');
    await visible(page, index ? 'Garden entrance' : 'Main entrance');
    await select(page, 'Event at this entrance').selectOption(event.id);
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), click(page, 'Read campus pass')]);
    return chooser;
  }));
  await click(employee, 'Show campus pass');
  const image = await employee.getByTestId('campus-pass-qr').screenshot();
  const validation = operations.validateEventTicket;
  try {
    const responses = await Promise.all(doors.map(async (page, index) => {
      const [response] = await Promise.all([
        page.waitForResponse(r => r.url().endsWith(validation.path) && r.request().method() === validation.method),
        choosers[index].setFiles({ name: 'campus.png', mimeType: 'image/png', buffer: image }),
      ]);
      const request = validation.input.parse(response.request().postDataJSON());
      expect(request.doorId).toBe(index ? 'door-b' : 'door-a');
      expect(request.eventId).toBe(event.id);
      return response;
    }));
    expect(responses.map(response => response.status())).toEqual([200, 200]);
    const decisions = await Promise.all(responses.map(async response => validation.output.parse(await response.json())));
    expect(decisions.map(result => result.decision).sort()).toEqual(['ADMITTED', 'DUPLICATE']);
    expect(decisions.every(result => result.eventId === event.id && result.version === decisions[0].version)).toBe(true);
    const winner = decisions.findIndex(decision => decision.decision === 'ADMITTED');
    await visible(doors[winner], 'Admitted. One entry confirmed.');
    await visible(doors[1 - winner], 'Duplicate. This pass has already been admitted.');
    const rows = await world.db.inspect('events').query(
      `SELECT door_id, state, funding FROM event_registrations WHERE tenant_id='headrun' AND campus_id='headrun-pilot'
        AND organiser_id='organiser-a' AND event_id=$1 AND registration_id=$2`, [event.id, ticket.id]);
    expect(rows.rows).toEqual([{ door_id: winner ? 'door-b' : 'door-a', state: 'ADMITTED', funding: 'CONFIRMED' }]);
  } finally {
    image.fill(0);
  }
  const admitted = await world.db.inspect('events').query(
    `SELECT count(*)::int AS entries FROM outbox_events WHERE tenant_id='headrun' AND campus_id='headrun-pilot'
      AND event_type='ticket.admitted' AND envelope->'data'->>'eventId'=$1`, [event.id]);
  expect(admitted.rows).toEqual([{ entries: 1 }]);

  // The named organiser has a single assigned role. Reload that account
  // to verify a fresh server report independently of the creating operator.
  const [report] = await Promise.all([
    second.page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname.endsWith('/reports/ORGANISER_SALES') && url.searchParams.get('itemId') === event.id;
    }),
    second.page.reload().then(() => select(second.page, 'Event').selectOption(event.id)),
  ]);
  expect(report.status()).toBe(200);
  const sales = operations.getScopedReport.output.parse(await report.json());
  expect(sales).toMatchObject({ freshness: 'CURRENT', result: { type: 'ORGANISER_SALES', eventId: event.id,
    bookings: 1, admissions: 1, salesPaise: 15000, settlements: [{ payoutPaise: 12000 }] } });
  await visible(second.page, ticket.id + ' · Admitted');
  await visible(second.page, 'Event settlements');
  await click(first.page, 'Outlet');
  await expect(button(first.page, 'Orders')).toBeVisible();
  await expect(button(first.page, 'Admissions')).toHaveCount(0);
  await expect(first.page.getByText(event.title)).toHaveCount(0);
  await expect(first.page.getByText(ticket.id, { exact: false })).toHaveCount(0);
  await expect(first.page.getByText(/Payable ₹120 · Due/)).toHaveCount(0);
});

test('A free event confirms without cash and releases the registration on cancellation @phone', async ({ world }) => {
  const { page: employee } = await world.login('customer');
  const { page: organiser } = await world.login('partner', { device: 'phone' });
  await click(organiser, 'Event organiser');
  const event = await publish(organiser, 'Lunchtime sketching', false);
  await campus(employee, 'Events & community', /^Events,/);
  await click(employee, 'Review registration for ' + event.title);
  const ticket = await receipt(employee, 'customer', 'registerForEvent', 'Simulate registration');
  expect(ticket.eventId).toBe(event.id);
  await visible(employee, 'Registration · Confirmed');
  await expect(button(employee, 'Choose payment method')).toHaveCount(0);
  await click(organiser, 'Refresh bookings');
  await visible(organiser, ticket.id + ' · Confirmed');
  await click(employee, 'Cancel registration');
  await click(employee, 'Confirm cancellation');
  await visible(employee, 'Registration · Cancelled');
  await expect(button(employee, 'Show campus pass')).toHaveCount(0);
  await click(organiser, 'Refresh bookings');
  await visible(organiser, ticket.id + ' · Cancelled');
});
