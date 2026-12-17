import { readFile } from 'node:fs/promises';
import { expect, test } from '../world.ts';
import { button, click, perform } from './invitation.ts';
import { layout } from './layout.ts';
import { apps, openScreens } from './screens.ts';

test('All ten workspaces and their empty states at four widths, including a real desk handover @desktop', async ({ world }) => {
  const pages = await openScreens(world);
  const { customer, admin, partner, tenant, visitor, security, facilities,
    'delivery-runner': runner, 'front-office': desk, 'parking-valet': lane } = pages;
  for (const app of apps) await layout(world, pages[app], app, 'workspace');

  await customer.getByRole('tab', { name: 'Campus', exact: true }).click();
  await click(customer, 'Help & support');
  await click(customer, /^Repairs,/);
  await click(customer, 'My repairs');
  await expect(customer.getByText('No repair requests yet.')).toBeVisible();
  await expect(facilities.getByText(/^No (open|assigned) repairs$/)).toBeVisible();
  await expect(desk.getByText('No requests in this tower.')).toBeVisible();
  await click(lane, 'View parking sessions');
  await expect(lane.getByText('No parking sessions for this duty.')).toBeVisible();
  await click(visitor, 'Parking');
  await expect(visitor.getByText(/No parking session is linked yet/)).toBeVisible();
  await expect(security.getByText('No active calls for this shift.')).toBeVisible();
  await admin.getByRole('combobox', { name: 'Workspace' }).selectOption({ label: 'Security overview' });
  await expect(admin.getByText('No incidents on this page.')).toBeVisible();

  // Exercise each hash route. A fragment by itself does not establish a
  // functioning navigation target for this client-side workspace.
  const navigation = tenant.getByRole('navigation', { name: 'Portal', exact: true });
  for (const [link, heading] of [['Departures', 'Employee departures'], ['Onboarding', 'Welcome your team'],
    ['Company settings', 'Company settings']]) {
    await navigation.getByRole('link', { name: link, exact: true }).click();
    const target = tenant.getByRole('heading', { level: 1, name: heading, exact: true });
    await expect(target).toBeFocused();
    await expect(target).toBeVisible();
    if (link === 'Onboarding') {
      const download = tenant.getByRole('link', { name: 'Download CSV template' });
      const [file] = await Promise.all([tenant.waitForEvent('download'), download.click()]);
      expect(await readFile(await file.path(), 'utf8')).toBe('employeeNumber,name,workEmail\r\n');
      await file.delete();
    }
  }
  await click(tenant, 'View my repairs');
  await expect(tenant.getByText('No repairs filed.')).toBeVisible();

  // The seeded desk delivery is real. Draining it makes the runner queue
  // genuinely empty and the same order must change in the partner's view.
  await click(partner, 'Orders');
  const job = await perform(runner, 'getDeliveryDestination', async () => {
    const claim = await perform(runner, 'claimDelivery', () => click(runner, 'Claim delivery'));
    expect(claim.state).toBe('ASSIGNED');
    await expect(runner.getByText('Delivery ' + claim.id + ' · Version ' + claim.version, { exact: true })).toBeVisible();
  });
  const row = partner.getByRole('listitem').filter({ hasText: job.orderId + ' · Desk delivery' });
  await expect(row.getByText(/Delivery · Assigned/)).toBeVisible();
  const pickup = await perform(runner, 'pickUpDelivery', () => click(runner, 'Confirm pickup'));
  expect(pickup.id).toBe(job.id);
  await expect(row.getByText(/Delivery · Picked up/)).toBeVisible();
  const delivery = await perform(runner, 'completeDelivery', () => click(runner, 'Delivered'));
  expect(delivery).toMatchObject({ id: job.id, orderId: job.orderId, state: 'DELIVERED' });
  await expect(runner.getByText('Delivery confirmed', { exact: true })).toBeVisible();
  await click(runner, 'Next delivery');
  await expect(runner.getByText('No pickups waiting')).toBeVisible();
  await partner.reload();
  await expect(row.getByText('Delivered', { exact: true })).toBeVisible();
  await partner.getByRole('combobox', { name: 'Show orders' }).selectOption('review');
  await expect(partner.getByText(/No matching orders/)).toBeVisible();
  for (const app of apps) await layout(world, pages[app], app, 'empty');

  // The five shared-device apps refuse a second controller on the same
  // browser installation. Retry while the original still owns the shift.
  for (const app of ['parking-valet', 'delivery-runner', 'security', 'front-office', 'facilities'] as const) {
    const duplicate = await pages[app].context().newPage();
    await duplicate.goto(world.url(app));
    const locked = duplicate.getByText('This desk is already open. Close the other tab before continuing.');
    await expect(locked).toBeVisible();
    await layout(world, duplicate, app, 'desk-in-use');
    await click(duplicate, 'Try again');
    await expect(locked).toBeVisible();
    await expect(duplicate.getByRole('button')).toHaveCount(1);
    await expect(button(duplicate, 'Try again')).toBeEnabled();
    await duplicate.close();
  }

  // The ordinary evaluator pilot has no interaction analytics purpose.
  // Rendering a screen or mutating an order cannot opt someone in.
  const count = await world.db.inspect('reporting').query('select count(*)::int as receipts from interaction_receipts');
  expect(count.rows).toEqual([{ receipts: 0 }]);

  for (const app of ['visitor', 'admin', 'partner', 'tenant', 'customer'] as const) {
    const page = pages[app];
    const web = app !== 'customer';
    const sensitive = web ? button(page, 'Sign out') : button(page, 'My repairs');
    await expect(sensitive).toBeVisible();
    await page.context().setOffline(true);
    try {
      await expect(page.getByText(web ? 'You’re offline. Reconnect to verify your access.' : 'You’re offline',
        { exact: true })).toBeVisible();
      await expect(sensitive).toHaveCount(0);
      if (!web) {
        await click(page, 'Try again');
        await expect(page.getByText(/Still offline/)).toBeVisible();
      }
      await layout(world, page, app, 'workspace-offline');
    } finally { await page.context().setOffline(false); }
    await expect(web ? button(page, 'Sign out') : button(page, 'Send test SOS')).toBeVisible();
    if (web) {
      await page.getByRole('link', { name: 'All portals' }).click();
      await expect(page.getByRole('button', { name: /Sign out of all portals/ })).toBeVisible();
    }
  }
});
