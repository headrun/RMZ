import { operations } from '@rmz/contracts';
import { setTimeout as wait } from 'node:timers/promises';
import { expect, test } from '../world.ts';
import { button, click, roster, submit } from './actors.ts';

test.use({ members: true });

test('PRD-42 · Ending Parking denies the open lane while Guard and Employee stay signed in @phone', async ({ world }) => {
  const { page: reporter } = await world.login('customer');
  const admin = await world.admin();
  const email = 'synthetic-shift@headrun.com';
  const employee = await world.employee(admin, email);
  // Registration and the required fresh employee login used two of S01's
  // three sends per account per minute. Keep the fourth challenge outside
  // that window, including when both roster changes fit in two TOTP steps.
  const nextWindow = Date.now() + 60_000;
  const account = await world.context(employee, 'customer');
  const member = account.authorities.find(a => a.permissions.includes(operations.getIdentitySession.permission))!;
  const change = await roster(world, admin);
  await change('pilot-guard-gate-a', member.resource);
  const parkingSlot = 'pilot-parking-parking-a';
  const shift = await change(parkingSlot, member.resource);
  const { page: guard, ctx: security } = await world.login('security', { email });
  await expect(guard.getByText('No active calls for this shift.')).toBeVisible();
  if (Date.now() < nextWindow) await wait(nextWindow - Date.now());
  const { page: lane, ctx: parking } = await world.login('parking-valet', { duty: 'Parking', email });
  expect(parking.authorities).toHaveLength(1);
  expect(security.authorities).toHaveLength(1);
  const [attendant] = parking.authorities;
  const [officer] = security.authorities;
  expect(attendant).toMatchObject({ principal: member.principal, role: 'parking', grantVersion: shift.revision });
  expect(officer).toMatchObject({ principal: member.principal, role: 'guard' });
  expect(attendant.permissions).not.toContain(operations.acceptIncident.permission);
  expect(officer.permissions).not.toContain(operations.openParkingSession.permission);
  expect(attendant.shiftId).not.toBe(officer.shiftId);
  expect(new Set([officer.sessionId, attendant.sessionId, member.sessionId]).size).toBe(3);
  await expect(lane.getByText('Fixed bays used')).toBeVisible();
  await click(lane, 'Read plate');
  const match = await submit(lane, 'Vehicle A', 'identifyParkingVehicle');
  expect(match.vehicleId).toBe('vehicle-a');
  await lane.getByLabel(/^Select bay /).first().click();
  await expect(button(lane, 'Confirm entry')).toBeEnabled();

  const context = new URL('/_pilot/parking-valet/context', lane.url()).href;
  expect((await lane.request.get(context)).status()).toBe(200);
  world.expectHTTP(lane, 401, /^\/_pilot\/parking-valet\/context$/);
  const ended = await change(parkingSlot);
  expect(ended.revision).toBe(shift.revision + 1);
  expect((await lane.request.get(context)).status()).toBe(401);
  await lane.bringToFront();
  await lane.getByLabel('Work email').waitFor({ timeout: 40_000 });
  await expect(button(lane, 'Confirm entry')).toHaveCount(0);
  await expect(button(lane, 'Read plate')).toHaveCount(0);
  expect((await world.db.inspect('mobility').query(`
    SELECT version FROM rmz_records WHERE tenant_id='headrun' AND campus_id='headrun-pilot'
      AND split_part(collection,'_',2)='parking'`)).rowCount).toBe(0);

  await reporter.bringToFront();
  const call = await submit(reporter, 'Send test SOS', 'createIncident');
  await guard.bringToFront();
  await expect(guard.getByText('Incident ' + call.incidentId, { exact: true })).toBeVisible();
  const accepted = await submit(guard, 'Accept SOS', 'acceptIncident', call.incidentId);
  expect(accepted).toMatchObject({ incidentId: call.incidentId, state: 'ACKNOWLEDGED' });
  await expect(reporter.getByRole('dialog', { name: 'Test SOS' }).getByText('Acknowledged')).toBeVisible();
  expect((await world.context(guard, 'security')).sessionId).toBe(security.sessionId);
  expect((await world.context(employee, 'customer')).sessionId).toBe(account.sessionId);
});
