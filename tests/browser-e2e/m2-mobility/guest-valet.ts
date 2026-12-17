import type { Page } from 'playwright/test';
import { expect, fillSecret, type MultiActorWorld } from '../world.ts';
import { button, click, perform, type Ticket } from './actions.ts';

export async function guestHandoff(world: MultiActorWorld, guest: Page, reference: string) {
  const { page: valet } = await world.login('parking-valet', { duty: 'Valet' });
  await click(valet, 'Read plate');
  await fillSecret(valet.getByLabel('Guest parking reference'), reference);
  const match = await perform(valet, 'Read guest vehicle', 'identifyParkingVehicle');
  expect(match.vehicleId === reference).toBe(true);
  await valet.getByLabel('Select bay bay-b on B1').click();
  const ticket = await perform(valet, 'Take valet custody', 'openParkingSession');
  expect(ticket).toMatchObject({ payer: 'VISITOR', state: 'PARKED', bayId: 'bay-b',
    service: { mode: 'VALET', custody: { state: 'PARKED' } } });
  await expect(valet.getByText(/Keys in custody/)).toBeVisible();
  return { valet, ticket };
}

export async function guestReturn(guest: Page, valet: Page, ticket: Ticket) {
  const requested = await perform(guest, 'Request vehicle return', 'requestValetReturn', ticket.id);
  expect(requested.service).toMatchObject({ custody: { state: 'REQUESTED' } });
  await expect(guest.getByText(/Wait for the attendant to confirm/)).toBeVisible();
  await expect(button(guest, 'Show valet PIN')).toHaveCount(0);
  await click(valet, 'Retrieve · ' + ticket.bayId);
  const ready = await perform(valet, 'Mark vehicle ready', 'markValetReady', ticket.id);
  expect(ready.service).toMatchObject({ custody: { readyAt: expect.any(String) } });
  await expect(guest.getByText(/Your vehicle is ready for collection/)).toBeVisible();
  await click(guest, 'Show valet PIN');
  const field = guest.getByLabel('valet PIN', { exact: true });
  const pin = await field.innerText().catch(() => { throw new Error('Missing private guest PIN'); });
  await fillSecret(valet.getByLabel('Owner PIN', { exact: true }), pin);
  const result = await perform(valet, 'Verify PIN and return', 'returnValetVehicle', ticket.id);
  expect(result.service).toMatchObject({ custody: { state: 'RETURNED' } });
  await expect(guest.getByText('Vehicle returned.')).toBeVisible();
  await expect(field).toHaveCount(0);
  await click(valet, 'Lock & hand over');
  await expect(valet.getByLabel('Work email')).toBeVisible();
}
