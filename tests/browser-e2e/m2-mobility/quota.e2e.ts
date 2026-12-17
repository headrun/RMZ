import { expect, test } from '../world.ts';
import { button, click, enter, exit, paidOnce, path, perform, response, travel } from './actions.ts';

test('PRD-06/08 fixed allocation, quota limits and conflicting occupancy across tenant and lane @desktop', async ({ world }) => {
  const { page: employee } = await world.login('customer');
  await travel(employee);
  const tenant = await world.tenant();
  await tenant.getByRole('link', { name: 'Company settings' }).click();
  const initial = await perform(tenant, 'View bay availability', 'getParkingAvailability');
  expect(initial).toMatchObject({ fixedQuota: 0, flexibleQuota: 8, fixedUsed: 0, flexibleUsed: 0 });
  const count = tenant.getByRole('spinbutton', { name: /Fixed bays/ });
  const save = button(tenant, 'Save allocation');
  await count.fill('9');
  await expect(save).toBeDisabled();
  await expect(tenant.getByText(/Keep the total within quota/)).toBeVisible();
  await count.fill('2');
  const assigned = await perform(tenant, 'Save allocation', 'setParkingAllocation', initial.id);
  expect(assigned).toMatchObject({ fixedQuota: 2, flexibleQuota: 6 });
  const bay = tenant.getByRole('combobox', { name: 'Unoccupied fixed bay' });
  await bay.selectOption('bay-a');
  await tenant.getByRole('combobox', { name: 'Employee vehicle' }).selectOption('vehicle-a');
  const record = await perform(tenant, 'Assign fixed bay', 'assignParkingBay', 'bay-a');
  expect(record).toMatchObject({ id: 'bay-a', fixedVehicleId: 'vehicle-a' });
  await expect(tenant.getByText('bay-a assigned to vehicle-a.')).toBeVisible();
  await count.fill('0');
  await expect(save).toBeDisabled();
  await count.fill('8');
  await expect(save).toBeEnabled();

  const { page: lane } = await world.login('parking-valet', { duty: 'Parking' });
  await expect(lane.getByText('2 fixed · 2 flexible free')).toBeVisible();
  const flex = await enter(lane, 'Vehicle C', 'bay-c', 'plate');
  // The tenant form still describes eight empty bays. A concurrent arrival must
  // prevent its otherwise valid attempt to move the occupied bay into fixed.
  world.expectHTTP(tenant, 409, new RegExp(path('setParkingAllocation', initial.id) + '$'));
  const [rejected] = await Promise.all([response(tenant, 'setParkingAllocation', initial.id), save.click()]);
  expect(rejected.status()).toBe(409);
  const fresh = await perform(tenant, 'View bay availability', 'getParkingAvailability');
  expect(fresh).toMatchObject({ fixedQuota: 2, flexibleQuota: 6, flexibleUsed: 1 });
  await count.fill('8');
  await expect(save).toBeDisabled();
  await click(lane, 'Clear vehicle');
  const fixed = await enter(lane, 'Vehicle A', 'bay-a', 'FASTag');
  await click(employee, 'Refresh parking');
  await expect(employee.getByText('Plate recognition', { exact: true })).toBeVisible();
  await expect(employee.getByText('FASTag', { exact: true })).toBeVisible();
  const used = await perform(tenant, 'Reload parking', 'getParkingAvailability');
  expect(used).toMatchObject({ fixedUsed: 1, flexibleUsed: 1,
    levels: [{ level: 'B1', fixedFree: 1, flexibleFree: 1 }, { level: 'B2', fixedFree: 0, flexibleFree: 4 }] });
  for (const [label, ticket] of [['Vehicle A', fixed], ['Vehicle C', flex]] as const) {
    await click(lane, 'Clear vehicle');
    await exit(lane, label, ticket);
    await expect(lane.getByText('Departure verified · ' + ticket.bayId)).toBeVisible();
    const receipt = await paidOnce(world, ticket, 5000, 'FASTAG');
    await click(employee, 'Refresh parking');
    await expect(employee.getByText(receipt, { exact: true })).toBeVisible();
  }
  // Only the parking connector returns these observation references. Ensure
  // both readers' matches, including their linked exits, became S04 claims.
  const { rows } = await world.db.inspect('mobility').query(`
    SELECT claim_id FROM mobility_claims WHERE tenant_id='headrun' AND campus_id='headrun-pilot'
      AND resource_id='parking-a' AND kind='PASSAGE' ORDER BY claim_id`);
  expect(rows.map(row => row.claim_id)).toEqual([
    'sensor-entry-a', 'sensor-entry-c', 'sensor-exit-a-' + fixed.id, 'sensor-exit-c-' + flex.id,
  ]);
  const released = await perform(tenant, 'Reload parking', 'getParkingAvailability');
  expect(released).toMatchObject({ fixedUsed: 0, flexibleUsed: 0, levels: assigned.levels });
  await bay.selectOption('bay-a');
  await perform(tenant, 'Release fixed assignment', 'assignParkingBay', 'bay-a');
  await expect(tenant.getByText('bay-a is back in the fixed pool.')).toBeVisible();
});
