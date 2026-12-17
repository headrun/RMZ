import { expect, fillSecret, test } from '../world.ts';
import { button, employeeQr, perform, response, scan } from './actions.ts';

test('Reception hands over a parcel and rejects a second collection with the same code @portrait', async ({ world }) => {
  const { page: employee } = await world.login('customer');
  const { page: desk } = await world.login('front-office', { duty: 'Reception B' });
  await button(desk, 'Parcels').click();
  await button(desk, 'New parcel').click();
  await desk.getByLabel('Consignment reference').fill(world.id);
  await desk.getByLabel('Parcel recipient ID').fill('pilot-employee');
  const parcel = await perform(desk, 'logParcel', 'Confirm receipt');
  expect(parcel).toMatchObject({ release: 'PENDING', state: 'HELD', custody: { state: 'ACCEPTED' } });
  await expect(desk.getByText('Parcel received. Await employee approval.')).toBeVisible();
  const title = 'Parcel ' + parcel.id;
  const row = desk.getByText(title, { exact: true }).locator('../..');
  await expect(row.getByText('Awaiting employee approval')).toBeVisible();
  await expect(button(desk, 'Collect')).toHaveCount(0);

  const inbox = await perform(employee, 'listActivityNotifications', 'Notifications');
  expect(inbox.items.filter(item => item.target === 'PARCEL' && item.targetId === parcel.id && item.title === 'Parcel waiting')).toHaveLength(1);
  await employee.keyboard.press('Escape');
  await employee.getByRole('tab', { name: 'Campus' }).click();
  await button(employee, 'Visitors & parcels').click();
  await employee.getByRole('button', { name: /^Parcels,/ }).click();
  const reference = parcel.id.slice(-8);
  await expect(employee.getByText(reference, { exact: true })).toBeVisible();
  const approval = await perform(employee, 'decideParcelRelease', 'Approve release for parcel ' + reference);
  expect(approval).toMatchObject({ id: parcel.id, release: 'APPROVED' });
  await expect(row.getByText('Employee approved')).toBeVisible();
  await row.getByRole('button', { name: 'Offer handover', exact: true }).click();
  const offer = await perform(desk, 'offerParcelHandover', 'Send custody offer');
  expect(offer).toMatchObject({ id: parcel.id, custody: { state: 'OFFERED' } });
  await button(desk, 'End shift').click();
  await expect(desk.getByLabel('Work email')).toBeVisible();
  await expect(desk.getByText(title, { exact: true })).toHaveCount(0);
  const { page: relief } = await world.login('front-office', { device: 'landscape', duty: 'Reception' });
  await button(relief, 'Parcels').click();
  await expect(relief.getByText('Release paused until the assigned operator accepts custody.')).toBeVisible();
  await expect(button(relief, 'Collect')).toHaveCount(0);
  const accepted = await perform(relief, 'acceptParcelHandover', 'Accept custody');
  expect(accepted).toMatchObject({ id: parcel.id, custody: { state: 'ACCEPTED' } });
  await expect(relief.getByText('Custody accepted.')).toBeVisible();

  await button(employee, 'Refresh parcels').click();
  world.expectHTTP(employee, 404, new RegExp('/parcels/' + parcel.id + '/pickup-code$'));
  const [absent] = await Promise.all([response(employee, 'getParcelPickupCode'), button(employee, 'Show collection code').click()]);
  expect(absent.status()).toBe(404);
  const issued = await perform(employee, 'requestParcelPickupCode', 'Request collection code');
  expect(issued.id).toBe(parcel.id);
  await expect(employee.getByText('Code requested. Show it only at the collection desk.')).toBeVisible();
  await button(employee, 'Show collection code').click();
  const code = await employee.getByText(/^\d{6}$/).innerText();
  await button(employee, 'Hide collection code').click();
  await employee.keyboard.press('Escape');
  await employee.getByRole('tab', { name: 'Today' }).click();
  // A second device on the same eligible duty has already started verification.
  // Keep its file chooser open while the first device commits the release.
  const duplicate = await world.admin('portrait');
  await duplicate.getByRole('combobox', { name: 'Workspace' }).selectOption({ label: 'Reception' });
  await fillSecret(duplicate.getByLabel('Pickup code for ' + parcel.id), code);
  await button(relief, 'Collect').click();
  await fillSecret(relief.getByLabel('Pickup code', { exact: true }), code);
  const collect = 'Verify recipient and collect';
  const [pending] = await Promise.all([duplicate.waitForEvent('filechooser'), button(duplicate, collect).click()]);
  await button(employee, 'Show pass').click();
  const qr = await employeeQr(employee);
  try {
    const receipt = await perform(relief, 'collectParcel', () => scan(relief, qr, collect));
    expect(receipt).toMatchObject({ state: 'COLLECTED', id: parcel.id, version: issued.version + 1 });
  } finally { qr.fill(0); }
  await expect(relief.getByText(/^Collection confirmed at/)).toBeVisible();
  await employee.keyboard.press('Escape');
  await button(employee, 'Show pass').click();
  const fresh = await employeeQr(employee);
  try {
    world.expectHTTP(duplicate, 409, new RegExp('/parcels/' + parcel.id + '/collections$'));
    const [denied] = await Promise.all([response(duplicate, 'collectParcel'),
      pending.setFiles({ name: 'scan.png', mimeType: 'image/png', buffer: fresh })]);
    expect(denied.status()).toBe(409);
  } finally { fresh.fill(0); }
  await expect(relief.getByText('Collected', { exact: true })).toBeVisible();
  await expect(button(relief, 'Collect')).toHaveCount(0);
  await expect(duplicate.getByText('This record changed. Refresh and review it before acting.')).toBeVisible();
  await button(duplicate, 'Refresh records').click();
  await expect(duplicate.getByText(/^Collected · Approval Approved · Custody Released/)).toBeVisible();
  await expect(duplicate.getByLabel('Pickup code for ' + parcel.id)).toHaveCount(0);
});
