import { operations, type OperationName, type Output } from '@rmz/contracts';
import type { Page } from 'playwright/test';
import { expect, type MultiActorWorld } from '../world.ts';
import { perform as visitAction } from '../m4-guest-analytics-ui-audit/invitation.ts';

export const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: true });
export const click = (page: Page, name: string | RegExp) => button(page, name).click();
export const path = (operation: OperationName, id = '') => operations[operation].path.replace('{id}', encodeURIComponent(id));

export function response(page: Page, operation: OperationName, id = '') {
  const endpoint = path(operation, id);
  return page.waitForResponse(r => r.request().method() === operations[operation].method &&
    new URL(r.url()).pathname.endsWith(endpoint));
}

export async function perform<K extends OperationName>(page: Page, name: string | RegExp, operation: K, id = '') {
  const [result] = await Promise.all([response(page, operation, id), click(page, name)]);
  expect(result.status(), operation).toBe(200);
  const parsed = operations[operation].output.safeParse(await result.json());
  if (!parsed.success) throw new Error(operation + ' receipt did not satisfy its contract');
  return parsed.data as Output<K>;
}

export async function travel(employee: Page) {
  await employee.getByRole('tab', { name: 'Campus', exact: true }).click();
  await click(employee, 'Travel & parking');
  await click(employee, /^Parking & EV,/);
  await expect(employee.getByText('No parking sessions yet')).toBeVisible();
}

export async function reopenParking(guest: Page) {
  // A new parking link or payer grant may already have renewed the dashboard.
  // Enter through Visit in either state and verify the renewed itinerary.
  await click(guest, 'Visit');
  const visit = await visitAction(guest, 'getVisitorItinerary', () => click(guest, 'Refresh visit'));
  await expect(guest.getByText(/Waiting for reception check-in/)).toBeVisible();
  await click(guest, 'Parking');
  return visit;
}

export type Ticket = Output<'openParkingSession'>;
export async function enter(lane: Page, vehicle: string, bay: string, reader: 'plate' | 'FASTag', valet = false) {
  await click(lane, 'Read ' + reader);
  const match = await perform(lane, vehicle, 'identifyParkingVehicle');
  expect(match.activeSessionId).toBeUndefined();
  await lane.getByLabel('Select bay ' + bay + ' on B1', { exact: true }).click();
  const ticket = await perform(lane, valet ? 'Take valet custody' : 'Confirm entry', 'openParkingSession');
  expect(ticket).toMatchObject({ bayId: bay, vehicleId: match.vehicleId, state: 'PARKED',
    entryMethod: reader.toUpperCase(), service: { mode: valet ? 'VALET' : 'SELF' } });
  await expect(lane.getByText('Bay occupied · ' + bay)).toBeVisible();
  return ticket;
}

export async function exit(lane: Page, vehicle: string, ticket: Ticket) {
  await click(lane, 'Read plate');
  await click(lane, 'Exit');
  const match = await perform(lane, vehicle, 'identifyParkingVehicle');
  expect(match).toMatchObject({ vehicleId: ticket.vehicleId, activeSessionId: ticket.id });
  const result = await perform(lane, 'Request exit and automatic fee', 'requestParkingExit', ticket.id);
  expect(result).toMatchObject({ id: ticket.id, state: 'EXIT_REQUESTED',
    settlement: { state: 'PENDING', obligationId: ticket.settlement.obligationId,
      feePaise: ticket.service.mode === 'VALET' ? 8000 : 5000 } });
}

export async function release(lane: Page, ticket: Ticket) {
  await expect(lane.getByText('Payment pending. Do not collect again.')).toBeVisible();
  await expect(button(lane, 'Record exception and release')).toBeDisabled();
  await click(lane, 'Provider timeout');
  const result = await perform(lane, 'Record exception and release', 'releaseParking', ticket.id);
  expect(result).toMatchObject({ id: ticket.id, state: 'EXIT_AUTHORISED',
    settlement: { state: 'PENDING', obligationId: ticket.settlement.obligationId } });
  await expect(lane.getByText('Departure verified · ' + ticket.bayId)).toBeVisible();
}

export async function paidOnce(world: MultiActorWorld, ticket: Ticket | Output<'reserveEvSlot'>, paise: number, method: string) {
  const { rows } = await world.db.inspect('payments-and-finance').query(`
    SELECT o.obligation_id, o.status, o.cash_due_paise::int AS amount, a.method, a.status AS outcome, c.receipt_id,
      (SELECT count(*)::int FROM finance_entries WHERE tenant_id=o.tenant_id AND campus_id=o.campus_id
        AND obligation_id=o.obligation_id AND debit_account=$3 AND amount_paise=o.cash_due_paise) AS collections,
      (SELECT count(*)::int FROM outbox_events WHERE tenant_id=o.tenant_id AND campus_id=o.campus_id
        AND event_type='funding.confirmed' AND envelope->>'subject'=o.obligation_id) AS confirmations
    FROM payment_obligations o
    LEFT JOIN payment_attempts a USING(tenant_id,campus_id,obligation_id)
    LEFT JOIN funding_confirmations c USING(tenant_id,campus_id,obligation_id)
    WHERE o.tenant_id='headrun' AND o.campus_id='headrun-pilot' AND o.source_type=$1 AND o.source_id=$2`,
  ['slotId' in ticket ? 'EV' : 'PARKING', ticket.id, method === 'HOST_BILLING' ? 'host-receivable' : 'gateway']);
  expect(rows).toEqual([{ obligation_id: ticket.settlement.obligationId, status: 'COMMITTED', amount: paise,
    method, outcome: method === 'HOST_BILLING' ? 'BILLED' : 'CAPTURED', receipt_id: expect.any(String), collections: 1, confirmations: 1 }]);
  return rows[0].receipt_id as string;
}
