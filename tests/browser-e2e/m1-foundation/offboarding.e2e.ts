import { operations, type Authority } from '@rmz/contracts';
import type { Page } from 'playwright/test';
import { employeeQr, response, scan } from '../m2-access-visitors-safety/actions.ts';
import { expect, test } from '../world.ts';
import { appoint, button, click, submit } from './actors.ts';

test.use({ members: true });

function proof(page: Page, grants: readonly Authority[], op: 'getIdentitySession' | 'listMobilityVehicles' |
  'getBooking' | 'listMyPaymentActivity', id = '') {
  const { path, permission } = operations[op];
  const actor = grants.find(a => a.permissions.includes(permission) &&
    (op !== 'listMyPaymentActivity' || a.resource === 'outlet-a'))!;
  const url = new URL('/_pilot/customer' + path.replace('{id}', id), page.url()).href;
  return async (status: 200 | 401) => {
    const result = await page.request.get(url, { headers: {
      'x-tenant-id': actor.tenant, 'x-campus-id': actor.campus,
      'x-rmz-session-id': actor.sessionId, 'x-rmz-grant-id': actor.grantId,
    }, maxRedirects: 0 });
    expect(result.status(), op).toBe(status);
    if (status === 200) return operations[op].output.parse(await result.json());
  };
}

test('PRD-02/03 · Departure blocks a previously issued pass, vehicle, booking and benefits on the open session @desktop',
  async ({ world }) => {
    const site = await world.admin();
    const employee = await world.employee(site, 'synthetic-leaver@headrun.com');
    const { authorities } = await world.context(employee, 'customer');
    const { page: tenant, ctx } = await appoint(world, site);
    const [member] = ctx.tenantAssignment!.assignment.people;
    expect(member.principal).toBe(authorities[0].principal);
    expect(member.vehicleId).toBeTruthy();
    expect(ctx.tenantAssignment!.assignment.vouchers.some(v => v.beneficiaryId === member.principal)).toBe(true);
    await expect(tenant.locator('body')).not.toContainText('synthetic-leaver@headrun.com');
    const { page: guard } = await world.login('security');
    await expect(button(guard, 'Scan campus pass')).toBeVisible();

    await tenant.getByRole('link', { name: 'Company settings', exact: true }).click();
    const initial = await submit(tenant, 'View bay availability', 'getParkingAvailability');
    await tenant.getByRole('spinbutton', { name: /Fixed bays/ }).fill('1');
    await submit(tenant, 'Save allocation', 'setParkingAllocation', initial.id);
    await tenant.getByLabel('Unoccupied fixed bay').selectOption('bay-a');
    await tenant.getByLabel('Employee vehicle').selectOption(member.vehicleId!);
    const bay = await submit(tenant, 'Assign fixed bay', 'assignParkingBay', 'bay-a');
    expect(bay).toMatchObject({ id: 'bay-a', fixedVehicleId: member.vehicleId });
    await expect(tenant.getByText('bay-a assigned to ' + member.vehicleId + '.')).toBeVisible();
    await tenant.getByRole('combobox', { name: 'Team member', exact: true }).selectOption(member.principal!);
    const voucher = await submit(tenant, 'Issue voucher', 'issueVoucher');
    expect(voucher.beneficiaryId).toBe(member.principal);

    await employee.bringToFront();
    await employee.getByRole('tab', { name: 'Campus', exact: true }).click();
    await click(employee, 'Travel & parking');
    await click(employee, /^Parking & EV,/);
    await click(employee, 'Self-parking');
    await expect(employee.getByText(member.vehicleId!, { exact: true })).toBeVisible();
    await employee.keyboard.press('Escape');
    await expect(button(employee, 'Self-parking')).toBeVisible();
    await click(employee, 'Back');
    await employee.getByRole('tab', { name: 'Me', exact: true }).click();
    await click(employee, 'Benefits & rewards');
    await expect(employee.getByText(new RegExp(voucher.voucherId.slice(-6) + '$'))).toBeVisible();
    await employee.keyboard.press('Escape');
    await employee.getByRole('tab', { name: 'Today', exact: true }).click();
    await click(employee, 'Book');
    await click(employee, 'Rooms');
    await click(employee, /^Review booking for Gulmohar/);
    const held = await submit(employee, 'Simulate booking', 'createBookingHold');
    await expect(employee.getByText('Booking · Confirmed')).toBeVisible();

    const access = [proof(employee, authorities, 'getIdentitySession'),
      proof(employee, authorities, 'listMobilityVehicles'),
      proof(employee, authorities, 'getBooking', held.bookingId),
      proof(employee, authorities, 'listMyPaymentActivity')];
    const [, vehicles, booking, benefits] = await Promise.all(access.map(check => check(200)));
    expect(vehicles).toMatchObject({ vehicles: [expect.objectContaining({ id: member.vehicleId })] });
    expect(booking).toMatchObject({ booking: { state: 'CONFIRMED', bookingId: held.bookingId } });
    expect(JSON.stringify(benefits).includes(voucher.voucherId)).toBe(true);

    await tenant.getByRole('link', { name: 'Departures', exact: true }).click();
    await tenant.getByRole('checkbox', { name: member.label + ' · ' + member.id, exact: true }).check();
    await click(tenant, 'Review departures (1)');
    const issued = await submit(employee, 'Open campus pass', 'issueCampusCredential');
    const qr = await employeeQr(employee);
    try {
      // Leave this browser open through its next 30s session check. Reloading
      // first would race that check and conceal whether the live QR was retired.
      world.expectHTTP(employee, 401, /^\/_pilot\/customer\/context$/);
      const departure = await submit(tenant, 'Confirm 1 departure', 'offboardEmployee', member.id);
      expect(departure).toMatchObject({ localAccess: 'DENIED', legacyDenial: 'PENDING',
        cancellations: 'PENDING', inventoryRestoration: 'PENDING' });
      await Promise.all(access.map(check => check(401)));
      expect((await employee.request.get(new URL('/_pilot/customer/context', employee.url()).href)).status()).toBe(401);
      expect(Date.parse(issued.expiresAt)).toBeGreaterThan(Date.now());
      world.expectHTTP(guard, 403, /\/passes\/validate$/);
      const [denied] = await Promise.all([response(guard, 'validateCampusPass'), scan(guard, qr)]);
      expect(denied.status()).toBe(403);
      await expect(guard.getByText(/^Access denied\. Check your assignment/)).toBeVisible();
      await expect(button(guard, 'Simulate entry')).toHaveCount(0);
    } finally { qr.fill(0); }
    await expect(employee.getByText('Your employee session is locked.', { exact: true }))
      .toBeVisible({ timeout: 45_000 });
    await expect(employee.getByTestId('campus-pass-qr')).toHaveCount(0);
    await expect(button(employee, 'Open campus pass')).toHaveCount(0);
    await expect(employee.locator('body')).not.toContainText(held.bookingId);
    await employee.reload();
    await expect(employee.getByLabel('Work email')).toBeVisible();
    await expect(employee.getByTestId('campus-pass-qr')).toHaveCount(0);
    await expect(button(employee, 'Show pass')).toHaveCount(0);
    await expect(employee.locator('body')).not.toContainText(member.vehicleId!);
    await expect(tenant.getByText('Denied', { exact: true })).toBeVisible();
    const events = await world.db.inspect('identity-and-tenancy').query(
      `SELECT envelope->'data' AS payload FROM outbox_events
        WHERE tenant_id='headrun' AND campus_id='headrun-pilot' AND event_type='identity.employee.offboarded'`);
    expect(events.rows).toEqual([{ payload: { employmentId: member.id, principalId: member.principal } }]);
    expect((await world.context(tenant, 'tenant')).mfaVerified).toBe(true);
    expect((await world.context(site, 'admin')).mfaVerified).toBe(true);
  });
