import { operations } from '@rmz/contracts';
import { expect, test } from '../world.ts';
import { button, click, enter, exit, paidOnce, perform, reopenParking, response } from './actions.ts';

test.use({ analytics: true });

test('PRD-05/06 unreadable plate falls back to the employee’s actual rotating pass at parking @phone', async ({ world }) => {
  const { page: employee } = await world.login('customer');
  const { page: lane } = await world.login('parking-valet', { duty: 'Parking' });
  await click(lane, 'Read plate');
  await click(lane, 'Cancel reading');
  await expect(lane.getByText(/No verified reading/)).toBeVisible();
  await click(employee, 'Show pass');
  const qr = await employee.getByTestId('campus-pass-qr').screenshot();
  try {
    const [picker] = await Promise.all([lane.waitForEvent('filechooser'), click(lane, 'Use campus pass')]);
    const [validated] = await Promise.all([response(lane, 'validateCampusPass'),
      picker.setFiles({ name: 'pass.png', mimeType: 'image/png', buffer: qr })]);
    expect(validated.status()).toBe(200);
    const scan = operations.validateCampusPass.output.parse(await validated.json());
    expect(scan).toMatchObject({ kind: 'EMPLOYEE', purpose: 'PARKING' });
  } finally { qr.fill(0); }
  const seen = await perform(lane, 'Check linked vehicle', 'identifyParkingVehicle');
  expect(seen.vehicleId).toBe('vehicle-a');
  await lane.getByLabel('Select bay bay-a on B1').click();
  const ticket = await perform(lane, 'Confirm entry', 'openParkingSession');
  expect(ticket).toMatchObject({ entryMethod: 'CAMPUS_PASS', vehicleId: seen.vehicleId, bayId: 'bay-a' });
  await click(employee, 'Access history');
  await click(employee, 'Parking sessions');
  await expect(employee.getByText('Campus pass', { exact: true }).last()).toBeVisible();
  await expect(button(employee, 'Walk to my car')).toBeVisible();
  await click(lane, 'Clear vehicle');
  await exit(lane, 'Vehicle A', ticket);
  await expect(lane.getByText('Departure verified · bay-a')).toBeVisible();
  const receipt = await paidOnce(world, ticket, 5000, 'FASTAG');
  await click(employee, 'Refresh parking');
  await expect(employee.getByText(receipt, { exact: true })).toBeVisible();
  await world.verifyActions(['parking-valet', 'openParkingSession']);
});

test('PRD-06 visitor with host terms sees the company receipt without a personal payment @phone', async ({ world }) => {
  const { page: guest } = await world.login('visitor');
  await click(guest, 'Parking');
  await expect(guest.getByText(/No parking session is linked yet/)).toBeVisible();
  const { page: lane } = await world.login('parking-valet', { duty: 'Parking' });
  const label = 'Visitor · host billed';
  const ticket = await enter(lane, label, 'bay-a', 'plate');
  expect(ticket.payer).toBe('HOST');
  await reopenParking(guest);
  await expect(guest.getByText('Host company', { exact: true })).toBeVisible();
  await expect(guest.getByText('Your host manages the parking charge.')).toBeVisible();
  await click(lane, 'Clear vehicle');
  await exit(lane, label, ticket);
  await expect(lane.getByText('Departure verified · bay-a')).toBeVisible();
  const receipt = await paidOnce(world, ticket, 5000, 'HOST_BILLING');
  await expect(guest.getByText('Settled · Receipt ' + receipt)).toBeVisible();
  await expect(button(guest, /^Pay by/)).toHaveCount(0);
});
