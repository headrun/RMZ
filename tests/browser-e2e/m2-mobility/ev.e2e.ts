import { operations } from '@rmz/contracts';
import { expect, test } from '../world.ts';
import { button, click, paidOnce, path, perform, response, travel } from './actions.ts';

test.use({ members: true });

test('PRD-09 two approved employees race for the last compatible EV slot, winner settles once @phone', async ({ world }) => {
  const { page: first } = await world.login('customer');
  const site = await world.admin();
  const second = await world.employee(site, 'synthetic-charging@headrun.com');
  const actors = [first, second];
  let listings = await Promise.all(actors.map(async page => {
    await travel(page);
    return perform(page, 'EV charging', 'listEvSlots');
  }));
  // Select one specific physical connector and window from the live rolling
  // schedule. Prefer the longest remaining walk-in interval for metering.
  const asOf = () => Math.min(...listings.map(feed => Date.parse(feed.asOf)));
  const walkIns = () => listings[0].slots.filter(slot => Date.parse(slot.startsAt) <= asOf() &&
    Date.parse(slot.endsAt) > Date.now() + 75_000 && listings[1].slots.some(s => s.id === slot.id));
  if (!walkIns().length) {
    // At the common 30/60/90 minute boundary the provider closes every current
    // walk-in. Wait only for the next published opening and refresh both apps.
    const next = Math.min(...listings.flatMap(feed => feed.slots.map(s => Date.parse(s.startsAt))).filter(start => start > asOf()));
    expect(next - Date.now()).toBeLessThanOrEqual(75_000);
    await first.waitForFunction(start => Date.now() >= start, next, { polling: 500, timeout: 80_000 });
    listings = await Promise.all(actors.map(page => perform(page, 'Refresh slots', 'listEvSlots')));
  }
  const selected = walkIns().sort((a, b) => Date.parse(b.endsAt) - Date.parse(a.endsAt))[0];
  expect(selected).toBeDefined();
  // Follow the imported provider reference from both app feeds into the
  // submitted requests and the single physical slot claim below.
  expect(selected.id).toBe('campus-pilot-' + selected.chargerId.slice('charger-'.length) + '-' + Date.parse(selected.startsAt));
  const minutes = (Date.parse(selected.endsAt) - Date.parse(selected.startsAt)) / 60_000;
  for (const listing of listings) {
    expect(listing.slots.filter(slot => slot.connector === selected.connector &&
      slot.startsAt === selected.startsAt && slot.endsAt === selected.endsAt)).toEqual([selected]);
  }
  const name = new RegExp('^' + selected.chargerId.replaceAll('-', ' ') + ' · ', 'i');
  await Promise.all(actors.map(async page => {
    await click(page, 'Connector, All connectors');
    await click(page, 'Choose connector, ' + selected.connector);
    await click(page, 'Duration, All durations');
    await click(page, 'Choose duration, ' + minutes + ' min');
    await expect(page.getByRole('button').filter({ hasText: /^Now$/ })).toHaveCount(1);
    await button(page, name).filter({ hasText: /^Now$/ }).click();
    await expect(button(page, 'Hold charging slot')).toBeEnabled();
  }));
  world.expectHTTP(actors, 409, new RegExp(path('reserveEvSlot') + '$'));
  const attempts = await Promise.all(actors.map(async page => {
    const [result] = await Promise.all([response(page, 'reserveEvSlot'), click(page, 'Hold charging slot')]);
    const request = operations.reserveEvSlot.input.parse(result.request().postDataJSON());
    expect(request.slotId).toBe(selected.id);
    return { result, page, request };
  }));
  expect(attempts[0].request.vehicleId).not.toEqual(attempts[1].request.vehicleId);
  const [winner, loser] = attempts.sort((a, b) => a.result.status() - b.result.status());
  expect([winner.result.status(), loser.result.status()]).toEqual([200, 409]);
  const ticket = operations.reserveEvSlot.output.parse(await winner.result.json());
  expect(ticket).toMatchObject({ slotId: selected.id, vehicleId: winner.request.vehicleId, state: 'HELD' });
  await expect(loser.page.getByText(/This action is no longer available/)).toBeVisible();
  await expect(button(loser.page, 'Review charging payment')).toHaveCount(0);
  const remaining = await perform(loser.page, 'Refresh slots', 'listEvSlots');
  expect(remaining.slots.some(slot => slot.id === selected.id)).toBe(false);
  const driver = winner.page;
  await click(driver, 'Review charging payment');
  const charge = await perform(driver, 'Review payment', 'createPaymentIntent');
  expect(charge).toMatchObject({ obligationId: ticket.settlement.obligationId, sourceId: ticket.id,
    sourceType: 'EV', grossPaise: selected.feePaise });
  await driver.getByRole('radio', { name: 'Credit or debit card' }).click();
  await perform(driver, /^Simulate payment · /, 'startPaymentAttempt', charge.obligationId);
  await expect(driver.getByText('Payment complete', { exact: true })).toBeVisible();
  await click(driver, 'Back to charging');
  const booked = await perform(driver, 'Confirm charging', 'confirmEvReservation', ticket.id);
  expect(booked).toMatchObject({ state: 'CONFIRMED', settlement: { state: 'SETTLED' } });
  const { page: lane } = await world.login('parking-valet', { duty: 'Parking' });
  const queue = await perform(lane, 'Check EV charging', 'listEvReservations');
  expect(queue.reservations).toEqual([booked]);
  await click(lane, 'View meter ' + ticket.id);
  const started = await perform(lane, 'Start charging', 'reconcileEvSession', ticket.id);
  expect(started.state).toBe('CHARGING');
  const halted = await perform(lane, 'Interrupt charging', 'reconcileEvSession', ticket.id);
  expect(halted.state).toBe('INTERRUPTED');
  await click(driver, 'Refresh reservations');
  await expect(driver.getByText(/Charging was interrupted/)).toBeVisible();
  const resumed = await perform(driver, 'Resume test charging', 'reconcileEvSession', ticket.id);
  expect(resumed.reading?.latestWh).toBe(halted.reading?.latestWh);
  await click(driver, 'Stop charging');
  const done = await perform(driver, 'Confirm stop', 'reconcileEvSession', ticket.id);
  expect(done.reading?.latestWh).toBeGreaterThan(halted.reading!.latestWh);
  expect(done.reading?.providerSessionId).toBe(started.reading?.providerSessionId);
  await expect(driver.getByText('Charge complete', { exact: true })).toBeVisible();
  const receipt = await paidOnce(world, ticket, charge.grossPaise, 'CARD');
  const claims = await world.db.inspect('mobility').query(`
    SELECT kind, claim_id, source_id FROM mobility_claims
    WHERE tenant_id='headrun' AND campus_id='headrun-pilot'
      AND (source_id=$1 OR (kind='SLOT' AND claim_id=$2)) ORDER BY kind`, [ticket.id, selected.id]);
  expect(claims.rows).toEqual([
    { kind: 'INVOICE', claim_id: 'invoice-' + ticket.id, source_id: ticket.id },
    { kind: 'METER_SESSION', claim_id: done.reading!.providerSessionId, source_id: ticket.id },
    { kind: 'OBLIGATION', claim_id: charge.obligationId, source_id: ticket.id },
    { kind: 'RECEIPT', claim_id: receipt, source_id: ticket.id },
    { kind: 'SLOT', claim_id: selected.id, source_id: ticket.id },
  ]);
  await click(lane, 'Refresh meter');
  await expect(lane.getByText('Receipt ' + receipt)).toBeVisible();
  await expect(lane.getByText(/ · completed$/)).toBeVisible();
});
