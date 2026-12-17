import { expect, test } from '../world.ts';
import { invite, issueLink, redeem } from '../m4-guest-analytics-ui-audit/invitation.ts';
import { click, exit, paidOnce, perform, reopenParking } from './actions.ts';
import { guestHandoff, guestReturn } from './guest-valet.ts';

test.use({ members: true });

test('PRD-07 invited guest requests an advance valet return, shows a PIN and settles through the visit link @phone', async ({ world }) => {
  const host = await world.employee(await world.admin(), 'synthetic-valet-host@headrun.com');
  const visit = await invite(host);
  const { guest, itinerary } = await redeem(world, await issueLink(host));
  expect(itinerary.id).toBe(visit.id);
  await click(guest, 'Parking');
  const reference = await guest.locator('code').innerText();
  expect(reference === 'vehicle-guest-m' + itinerary.memberId.replaceAll('-', '')).toBe(true);
  const { valet, ticket } = await guestHandoff(world, guest, reference);
  expect((await reopenParking(guest)).memberId).toBe(itinerary.memberId);
  await expect(guest.getByText('B1 · bay-b')).toBeVisible();
  await guestReturn(guest, valet, ticket);
  const { page: lane } = await world.login('parking-valet', { duty: 'Parking' });
  await exit(lane, 'Guest ••' + reference.slice(-6).toUpperCase(), ticket);
  expect((await reopenParking(guest)).memberId).toBe(itinerary.memberId);
  const card = await perform(guest, 'Pay by card', 'startPaymentAttempt', ticket.settlement.obligationId);
  expect(card.attempt).toMatchObject({ method: 'CARD', amountPaise: 8000 });
  await expect(lane.getByText('Departure verified · bay-b')).toBeVisible();
  const receipt = await paidOnce(world, ticket, 8000, 'CARD');
  await expect(guest.getByText('Settled · Receipt ' + receipt)).toBeVisible();
});
