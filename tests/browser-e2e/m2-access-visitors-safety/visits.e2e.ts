import type { Page } from 'playwright/test';
import { exit, paidOnce, release } from '../m2-mobility/actions.ts';
import { invite, issueLink, redeem } from '../m4-guest-analytics-ui-audit/invitation.ts';
import { expect, fillSecret, test, type MultiActorWorld } from '../world.ts';
import { button, perform, response, scan } from './actions.ts';

test.use({ members: true });
async function visitorQr(guest: Page, dismiss: 'Close pass' | 'Visit' = 'Close pass') {
  await button(guest, 'Campus pass').click();
  const symbol = guest.getByRole('img', { name: 'Visitor QR for the Headrun test reader' });
  const buffer = await symbol.screenshot();
  try {
    // A parking grant refresh can dismiss the pass after capture. Visit is
    // available in both states and closes any still-open pass on navigation.
    await button(guest, dismiss).click();
    await expect(symbol).toHaveCount(0);
    await expect(button(guest, 'Campus pass')).toHaveAttribute('aria-expanded', 'false');
    return buffer;
  } catch (error) {
    buffer.fill(0);
    throw error;
  }
}

async function arrivals(world: MultiActorWorld, visit: string) {
  const result = await world.db.inspect('visitors-and-parcels').query(
    `SELECT envelope->'data' AS payload FROM outbox_events
    WHERE tenant_id='headrun' AND campus_id='headrun-pilot' AND event_type='visitor.arrival-confirmed'
      AND envelope->'data'->>'visitId'=$1 ORDER BY envelope->'data'->>'memberId'`, [visit]);
  return result.rows.map(row => row.payload);
}

async function retired(world: MultiActorWorld, guard: Page, qr: Buffer) {
  try {
    world.expectHTTP(guard, 403, /\/passes\/validate$/);
    const [refused] = await Promise.all([response(guard, 'validateCampusPass'), scan(guard, qr)]);
    expect(refused.status()).toBe(403);
    await expect(guard.getByText(/^Access denied\. Check your assignment/)).toBeVisible();
    await expect(guard.getByText('Visitor pass verified')).toHaveCount(0);
  } finally { qr.fill(0); }
}

test('A group member goes through the gate, two reception tablets and checkout while the other is revoked @portrait', async ({ world }) => {
  const admin = await world.admin('landscape');
  const host = await world.employee(admin);
  const { page: guard } = await world.login('security');
  const { page: desk } = await world.login('front-office', { duty: 'Reception B' });
  await admin.getByRole('combobox', { name: 'Workspace' }).selectOption({ label: 'Reception' });
  const visit = await invite(host, ['010', '011']);
  const { guest, itinerary } = await redeem(world, await issueLink(host, '010'));
  expect(itinerary).toMatchObject({ id: visit.id, memberId: visit.members[0].memberId });
  const gate = await visitorQr(guest);
  try {
    const decision = await perform(guard, 'validateCampusPass', () => scan(guard, gate));
    expect(decision).toMatchObject({ kind: 'VISITOR', purpose: 'GATE' });
    await expect(guard.getByText('Direct the visitor to reception for check-in.')).toBeVisible();
  } finally { gate.fill(0); }
  expect(await arrivals(world, visit.id)).toEqual([]);
  await expect(host.getByText('0 of 2 arrived')).toBeVisible();
  await expect(button(admin, 'Scan pass for guest-010')).toBeVisible();
  const [first, second] = [await visitorQr(guest), await visitorQr(guest)];
  try {
    const [a, b] = await Promise.all([
      perform(desk, 'checkInVisitor', () => scan(desk, first, 'Scan visitor pass')),
      perform(admin, 'checkInVisitor', () => scan(admin, second, 'Scan pass for guest-010')),
    ]);
    expect(a.id).toBe(visit.id);
    expect(a.memberId).toBe(itinerary.memberId);
    expect(b).toEqual(a);
    expect(await arrivals(world, visit.id)).toEqual([expect.objectContaining({
      visitId: visit.id, memberId: a.memberId, arrivalId: a.arrivalId,
    })]);
  } finally { first.fill(0); second.fill(0); }
  await expect(host.getByText('1 of 2 arrived')).toBeVisible();
  await expect(button(desk, 'Check out guest-010')).toBeVisible();
  await expect(button(desk, 'Scan for guest-011')).toBeVisible();
  await expect(guest.getByText(/Checked in/)).toBeVisible();
  await button(desk, 'Check out guest-010').click();
  const leave = await visitorQr(guest);
  world.expectHTTP(guest, 403, /\/_pilot\/visitor\/context$/);
  await perform(desk, 'checkOutVisitor', 'Confirm checkout');
  await retired(world, guard, leave);
  await expect(guest.getByText(/Entry and visitor services are unavailable/)).toBeVisible();
  await expect(button(guest, 'Campus pass')).toHaveCount(0);

  const other = await redeem(world, await issueLink(host, '011'));
  await button(host, 'Revoke invitation for Guest 011').click();
  const unused = await visitorQr(other.guest);
  world.expectHTTP(other.guest, 403, /\/_pilot\/visitor\/context$/);
  await perform(host, 'revokeVisitMember', 'Confirm revocation for Guest 011');
  await retired(world, guard, unused);
  await expect(other.guest.getByText(/Entry and visitor services are unavailable/)).toBeVisible();
  expect(await arrivals(world, visit.id)).toHaveLength(1);
  await hostAlert(host, visit.id);
});

async function hostAlert(host: Page, id: string) {
  await host.keyboard.press('Escape');
  await host.getByRole('tab', { name: 'Today' }).click();
  const inbox = await perform(host, 'listActivityNotifications', 'Notifications');
  const items = inbox.items.filter(item => item.target === 'VISIT' && item.targetId === id);
  expect(items).toHaveLength(1);
  await expect(host.getByRole('button', { name: /^A guest arrived,/ })).toHaveCount(1);
  const [refresh] = await Promise.all([response(host, 'listActivityNotifications'), button(host, 'Refresh alerts').click()]);
  expect([200, 304]).toContain(refresh.status());
  await expect(host.getByRole('button', { name: /^A guest arrived,/ })).toHaveCount(1);
}

test.describe('Designated direct entry gate', () => {
  test.use({ firstScan: true });
  test('FIRST_SCAN confirms an individual at the gate and a later reception scan returns the same receipt @landscape', async ({ world }) => {
    const admin = await world.admin();
    const host = await world.employee(admin);
    const { page: guard } = await world.login('security');
    const { page: desk } = await world.login('front-office');
    const visit = await invite(host);
    const { guest, itinerary } = await redeem(world, await issueLink(host));
    const first = await visitorQr(guest);
    try {
      const gate = await perform(guard, 'checkInVisitor', () => scan(guard, first));
      expect(gate).toMatchObject({ id: visit.id, memberId: itinerary.memberId, state: 'ARRIVED' });
      await expect(guard.getByText('Arrival confirmed at this gate.')).toBeVisible();
      await expect(host.getByText('1 of 1 arrived')).toBeVisible();
      await expect(button(desk, 'Check out guest-010')).toBeVisible();
      await expect(guest.getByText(/Checked in/)).toBeVisible();
      const second = await visitorQr(guest);
      try {
        const again = await perform(desk, 'checkInVisitor', () => scan(desk, second, 'Scan visitor pass'));
        expect(again).toEqual(gate);
        await expect(desk.getByText(/^Arrival confirmed at/)).toBeVisible();
      } finally { second.fill(0); }
      expect(await arrivals(world, visit.id)).toEqual([expect.objectContaining({
        visitId: visit.id, memberId: gate.memberId, arrivalId: gate.arrivalId,
      })]);
      await hostAlert(host, visit.id);
    } finally { first.fill(0); }
  });
});

test('A lost check-in response is recovered by receipt before a repeat scan @landscape', async ({ world }) => {
  const host = await world.employee(await world.admin());
  const { page: desk } = await world.login('front-office');
  const visit = await invite(host);
  const { guest, itinerary } = await redeem(world, await issueLink(host));
  const qr = await visitorQr(guest);
  const endpoint = new URL('/_pilot/front-office/api/v1/visits/' + visit.id + '/check-ins', desk.url()).href;
  let writes = 0;
  desk.on('request', request => { if (request.url() === endpoint && request.method() === 'POST') writes++; });
  // The genuine request reaches the writer. Interrupt this one browser's
  // response only after the gateway has received a successful commit.
  const cdp = await desk.context().newCDPSession(desk);
  try {
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: endpoint, requestStage: 'Response' }] });
    const paused = new Promise<{ requestId: string; responseStatusCode?: number }>(resolve =>
      cdp.once('Fetch.requestPaused', resolve));
    const failed = desk.waitForEvent('requestfailed', request => request.url() === endpoint);
    await scan(desk, qr, 'Scan visitor pass');
    const dropped = await paused;
    expect(dropped.responseStatusCode).toBe(200);
    await cdp.send('Fetch.failRequest', { requestId: dropped.requestId, errorReason: 'Aborted' });
    await failed;
  } finally {
    qr.fill(0);
    await cdp.detach();
  }
  await expect(desk.getByText(/Outcome unknown/)).toBeVisible();
  const status = await perform(desk, 'getVisitorOperationStatus', 'Pending work');
  expect(status.outcome.state).toBe('COMMITTED');
  if (status.outcome.state !== 'COMMITTED') throw new Error('Missing check-in receipt');
  const { resultId } = status.outcome;
  await expect(desk.getByText('Receipt ' + resultId)).toBeVisible();
  await button(desk, 'Acknowledge').click();
  await expect(desk.getByText('No pending work for this duty.')).toBeVisible();
  expect(writes).toBe(1);
  await button(desk, 'Arrivals').click();
  await expect(button(desk, 'Check out guest-010')).toBeVisible();
  await expect(guest.getByText(/Checked in/)).toBeVisible();
  const fresh = await visitorQr(guest);
  try {
    const receipt = await perform(desk, 'checkInVisitor', () => scan(desk, fresh, 'Scan visitor pass'));
    expect(receipt).toMatchObject({ id: visit.id, memberId: itinerary.memberId, arrivalId: resultId });
    expect(writes).toBe(2);
  } finally { fresh.fill(0); }
  expect(await arrivals(world, visit.id)).toEqual([expect.objectContaining({ arrivalId: resultId })]);
  await hostAlert(host, visit.id);
});

test('Checkout retires gate access but keeps only the open parking payment @phone', async ({ world }) => {
  const host = await world.employee(await world.admin());
  const { page: lane } = await world.login('parking-valet', { duty: 'Parking' });
  const { page: desk } = await world.login('front-office');
  const { page: guard } = await world.login('security');
  const visit = await invite(host);
  const { guest, itinerary } = await redeem(world, await issueLink(host));
  await button(guest, 'Parking').click();
  const reference = await guest.locator('code').innerText();
  expect(reference === 'vehicle-guest-m' + itinerary.memberId.replaceAll('-', '')).toBe(true);
  // The delayed FASTag exercise keeps the original charge open. Only an
  // authorised release creates a payment request that survives checkout.
  await button(lane, 'Read FASTag').click();
  await fillSecret(lane.getByLabel('Guest parking reference'), reference);
  const match = await perform(lane, 'identifyParkingVehicle', 'Read guest vehicle');
  expect(match.vehicleId === reference).toBe(true);
  await lane.getByLabel(/^Select bay /).first().click();
  const ticket = await perform(lane, 'openParkingSession', 'Confirm entry');
  expect(ticket).toMatchObject({ state: 'PARKED', entryMethod: 'FASTAG', payer: 'VISITOR', service: { mode: 'SELF' } });
  await expect(lane.getByText('Bay occupied · ' + ticket.bayId)).toBeVisible();
  await button(lane, 'Clear vehicle').click();
  await button(guest, 'Visit').click();
  const parked = await perform(guest, 'getVisitorItinerary', 'Refresh visit');
  expect(parked.memberId).toBe(itinerary.memberId);
  const arrival = await visitorQr(guest, 'Visit');
  try {
    const confirmed = await perform(desk, 'checkInVisitor', () => scan(desk, arrival, 'Scan visitor pass'));
    expect(confirmed).toMatchObject({ id: visit.id, memberId: itinerary.memberId });
    expect(await arrivals(world, visit.id)).toEqual([expect.objectContaining({ arrivalId: confirmed.arrivalId })]);
  } finally { arrival.fill(0); }
  await expect(guest.getByText('Checked in.', { exact: true })).toBeVisible();
  await exit(lane, 'Guest ••' + reference.slice(-6).toUpperCase(), ticket);
  await release(lane, ticket);
  await expect(lane.getByText('Payment requested from payer')).toBeVisible();
  await button(desk, 'Check out guest-010').click();
  await button(guest, 'Visit').click();
  const renewed = await perform(guest, 'getVisitorItinerary', 'Refresh visit');
  expect(renewed.memberId).toBe(itinerary.memberId);
  await expect(guest.getByText('Checked in.', { exact: true })).toBeVisible();
  const last = await visitorQr(guest, 'Visit');
  const checkout = await perform(desk, 'checkOutVisitor', 'Confirm checkout');
  expect(checkout).toMatchObject({ id: visit.id, memberId: itinerary.memberId, state: 'CHECKED_OUT' });
  await retired(world, guard, last);
  await expect(guest.getByRole('heading', { name: 'Your visit has ended' })).toBeVisible();
  await expect(button(guest, 'Campus pass')).toHaveCount(0);
  await expect(guest.getByRole('button', { name: /^Open / })).toHaveCount(1);
  const remaining = await perform(guest, 'getOutstandingVisitService', 'Open parking payment');
  expect(remaining).toMatchObject({ kind: 'PARKING_PAYMENT', resourceId: ticket.id });
  await expect(button(guest, 'Request vehicle return')).toHaveCount(0);
  await expect(button(guest, 'Pay by card')).toBeEnabled();
  const card = await perform(guest, 'startPaymentAttempt', 'Pay by card');
  expect(card.obligationId).toBe(ticket.settlement.obligationId);
  expect(card.attempt).toMatchObject({ method: 'CARD', amountPaise: 5000 });
  await expect(lane.getByText('Payment confirmed', { exact: true })).toBeVisible();
  await expect(guest.getByText('Parking payment confirmed. All services are complete.', { exact: true })).toBeVisible();
  await expect(guest.getByRole('button', { name: /^Open / })).toHaveCount(0);
  const receipt = await paidOnce(world, ticket, 5000, 'CARD');
  await button(lane, 'Check current status').click();
  await expect(lane.getByText('Receipt ' + receipt)).toBeVisible();
  await expect(button(guest, 'Campus pass')).toHaveCount(0);
});

test.describe('Tenant reception review', () => {
  test.use({ members: false });
  test('A tenant administrator revokes a live visitor QR before the gate can admit it @desktop', async ({ world }) => {
    const { page: guest, ctx } = await world.login('visitor');
    const member = ctx.visitor;
    if (!member) throw new Error('Missing visitor scope');
    const tenant = await world.tenant();
    const { page: guard } = await world.login('security');
    await tenant.getByRole('link', { name: 'Company settings' }).click();
    const roster = await perform(tenant, 'listExpectedVisitors', 'Review visitors');
    const target = roster.visits.find(row => row.id === member.visitId);
    expect(target?.members).toEqual([expect.objectContaining({ memberId: member.memberId, state: 'EXPECTED' })]);
    const row = tenant.locator('.tenant-row').filter({ hasText: member.memberId });
    await expect(row.getByText('expected', { exact: true })).toBeVisible();
    const qr = await visitorQr(guest);
    world.expectHTTP(guest, 403, /\/_pilot\/visitor\/context$/);
    const revoked = await perform(tenant, 'revokeVisitMember', () => row.getByRole('button', { name: 'Revoke' }).click());
    expect(revoked).toMatchObject({ memberId: member.memberId, state: 'REVOKED' });
    await retired(world, guard, qr);
    await expect(row.getByText('revoked', { exact: true })).toBeVisible();
    await expect(guest.getByText(/Entry and visitor services are unavailable/)).toBeVisible();
    expect(await arrivals(world, member.visitId)).toEqual([]);
  });
});
