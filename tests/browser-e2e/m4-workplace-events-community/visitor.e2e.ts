import { operations } from '@rmz/contracts';
import type { Page } from 'playwright/test';
import { expect, test } from '../world.ts';
import { invite, issueLink, redeem } from '../m4-guest-analytics-ui-audit/invitation.ts';
import { button, click, field, receipt, visible } from './actions.ts';

test.use({ members: true });

async function deniedLocation(page: Page) {
  expect(await page.evaluate(async () => (await navigator.permissions.query({ name: 'geolocation' })).state))
    .toBe('denied');
}

const route = operations.getIndoorRoute;
const selected = route.input.parse({ fromLocationId: 'atrium-a', toLocationId: 'room-a', mapVersion: 1, stepFree: true });

async function skybridgeRoute(page: Page, app: 'visitor' | 'customer') {
  // The invitation's initial route to the café can finish after Show route.
  // Both use the same GET path, so match every field of the selected request.
  const fields = Object.entries(selected);
  const [response] = await Promise.all([
    page.waitForResponse(reply => {
      const request = reply.request();
      const url = new URL(request.url());
      return request.method() === route.method && url.pathname === '/_pilot/' + app + route.path &&
        url.searchParams.size === fields.length && fields.every(([key, value]) => url.searchParams.get(key) === String(value));
    }),
    click(page, app === 'visitor' ? 'Show route' : 'Get directions'),
  ]);
  expect(response.status(), app + ' selected route').toBe(200);
  return route.output.parse(await response.json());
}

test('Manual wayfinding uses the public skybridge and lift with location denied @phone', async ({ world }) => {
  const employee = await world.employee(await world.admin());
  await invite(employee);
  const { guest } = await redeem(world, await issueLink(employee));
  await Promise.all([employee, guest].map(deniedLocation));
  await click(guest, 'Get directions');
  const start = guest.getByLabel('Starting point');
  await start.selectOption(selected.fromLocationId);
  const destination = guest.getByLabel('Destination');
  await expect(destination.getByRole('option', { name: /Gulmohar|Tower A · Desk A|B1 parking/ })).toHaveCount(0);
  await destination.selectOption(selected.toLocationId);
  await expect(start).toHaveValue(selected.fromLocationId);
  await expect(destination).toHaveValue(selected.toLocationId);
  const publicPath = await skybridgeRoute(guest, 'visitor');
  await visible(guest, 'Start at the landmark below. No location permission needed.');
  await visible(guest, 'Cross the skybridge to Tower A and turn left.');
  await visible(guest, 'You have arrived.');
  await expect(guest.getByRole('listitem').filter({ hasText: 'You have arrived.' })).toContainText('Meeting room A');

  await employee.reload();
  await expect(button(employee, /Guest 010, .*Courtyard café/)).toBeVisible();
  await click(employee, 'Map');
  await click(employee, 'From, Tower A lobby');
  await click(employee, 'Choose from, Tower A east entrance');
  await expect(button(employee, 'From, Tower A east entrance')).toBeVisible();
  await expect(button(employee, 'To, Meeting room A')).toBeVisible();
  await visible(employee, 'Choose a landmark to start. Your location stays private.');
  await expect(employee.getByRole('switch', { name: 'Step-free route' })).toBeChecked();
  const path = await skybridgeRoute(employee, 'customer');
  // Guest endpoints belong to the public reception grant. The employee
  // reaches the same physical meeting room through their own tower grant.
  for (const [route, resource] of [[publicPath, 'desk-a'], [path, 'tower-a']] as const) {
    expect(route.mapVersion).toBe(selected.mapVersion);
    const steps = route.steps.map(step => step.location);
    expect(steps.map(step => step.id)).toEqual(['atrium-a', 'link-b', 'bridge-b', 'room-a']);
    expect(steps.map(step => step.floorId)).toEqual(['ground', 'ground', '2', '2']);
    expect(steps.map(step => step.buildingId)).toEqual([resource, 'building-b', 'building-b', resource]);
    expect(steps[3]).toMatchObject({ kind: 'ROOM', label: 'Meeting room A' });
  }
  await click(employee, 'Start directions');
  await visible(employee, 'Step 1 of 4');
  await expect(button(employee, 'Previous')).toBeDisabled();
  await click(employee, 'Next');
  await visible(employee, 'Take the atrium lift to floor 2.');
  await click(employee, 'Next');
  await visible(employee, 'Building B skybridge · Floor 2');
  await click(employee, 'Next');
  // A manually stepped guide can confirm only the end of the instructions.
  await visible(employee, 'Step 4 of 4');
  await visible(employee, 'Meeting room A · Floor 2');
  await visible(employee, 'End of route.');
  await expect(button(employee, 'Next')).toHaveCount(0);
  await click(employee, 'End directions');
  await expect(button(employee, 'Start directions')).toBeVisible();
  await visible(employee, 'End of route.');
  await Promise.all([employee, guest].map(deniedLocation));
});

test('Visitor reports a lost umbrella and reception verifies and returns its held match once @landscape', async ({ world }) => {
  const host = await world.employee(await world.admin());
  await invite(host);
  const { guest, itinerary } = await redeem(world, await issueLink(host));
  const description = 'Yellow umbrella with a blue handle';
  await click(guest, 'Help');
  await guest.getByLabel('Where did you last see the item?').selectOption('lobby-a');
  await field(guest, 'Item type').fill('Umbrella');
  await guest.getByLabel(/^Description/).fill(description);
  const lost = await receipt(guest, 'visitor', 'reportWorkplaceItem', 'Send report');
  expect(lost).toMatchObject({ kind: 'LOST', state: 'REPORTED', category: 'Umbrella', locationId: 'lobby-a' });
  await visible(guest, 'Report recorded. Ask reception to check for a match.');
  await guest.getByLabel(/^How can reception identify your item/).fill(description);
  // The invitation grants the visitor access only to the matched umbrella
  // already in reception custody. A lost report grants no additional access.
  const claim = await receipt(guest, 'visitor', 'createItemClaim', 'Submit claim');
  expect(claim.state).toBe('SUBMITTED');
  expect(claim.itemId).not.toBe(lost.id);
  await visible(guest, 'Waiting for reception to review your claim.');
  const { page: desk } = await world.login('front-office');
  await click(desk, 'Lost & found');
  await click(desk, 'Items');
  await click(desk, 'View item ' + lost.id);
  await visible(desk, 'LOST · REPORTED');
  await visible(desk, description);
  await click(desk, 'Back to lost & found');
  await click(desk, 'Claims');
  await click(desk, 'View claim ' + claim.id);
  await visible(desk, 'FOUND · HELD');
  await visible(desk, description);
  await expect(button(desk, 'Record return')).toHaveCount(0);
  await click(desk, 'Verify ownership');
  expect(await receipt(desk, 'front-office', 'reviewItemClaim', 'Confirm · Verify ownership', claim.id))
    .toMatchObject({ id: claim.id, itemId: claim.itemId, state: 'VERIFIED' });
  const verified = await receipt(guest, 'visitor', 'getItemClaim', 'Refresh claim', claim.id);
  expect(verified).toMatchObject({ id: claim.id, itemId: claim.itemId, state: 'VERIFIED' });
  expect(verified.version).toBeGreaterThan(claim.version);
  await visible(guest, 'Verified. Ask reception about collection.');
  await click(desk, 'Record return');
  const returned = await receipt(desk, 'front-office', 'recordItemReturn', 'Confirm · Record return', claim.id);
  expect(returned).toMatchObject({ id: claim.id, itemId: claim.itemId, state: 'RETURNED' });
  expect(returned.version).toBeGreaterThan(verified.version);
  await visible(desk, 'Claim · Returned');
  await expect(button(desk, 'Record return')).toHaveCount(0);
  const awards = await world.db.inspect('workplace-services').query(
    `SELECT claim_id, receipt_digest IS NOT NULL AND returned_at >= verified_at AS received
       FROM workplace_claim_awards WHERE tenant_id='headrun' AND campus_id='headrun-pilot'
         AND resource_id='desk-a' AND item_id=$1`, [claim.itemId]);
  expect(awards.rows).toEqual([{ claim_id: claim.id, received: true }]);

  // Returning the held item ends the match and open claim. Reacquire this
  // guest's visit before checking what Help still permits after collection.
  const reopened = await receipt(guest, 'visitor', 'getVisitorItinerary', () => guest.reload(), itinerary.id);
  expect(reopened).toMatchObject({ id: itinerary.id, memberId: itinerary.memberId, entitlementId: itinerary.entitlementId });
  await click(guest, 'Help');
  await expect(guest.getByLabel('Where did you last see the item?')).toBeVisible();
  await expect(button(guest, 'Send report')).toBeEnabled();
  await expect(button(guest, 'Refresh claim')).toHaveCount(0);
  await expect(button(guest, 'Submit claim')).toHaveCount(0);
  await expect(guest.getByLabel(/^How can reception identify your item/)).toHaveCount(0);
  await expect(guest.getByText('Verified. Ask reception about collection.')).toHaveCount(0);
});
