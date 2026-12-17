import type { Page } from 'playwright/test';
import { operations, type OperationName, type Output } from '@rmz/contracts';
import { staffResult, staffRoster } from '../../../tools/headrun/staff/contracts.ts';
import { expect, type MultiActorWorld } from '../world.ts';

export const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: true });
export const click = (page: Page, name: string | RegExp) => button(page, name).click();

export async function submit<K extends OperationName>(
  page: Page, label: string | RegExp, key: K, id = '',
): Promise<Output<K>> {
  const { method, output, path } = operations[key];
  const [response] = await Promise.all([
    page.waitForResponse(r => r.request().method() === method &&
      new URL(r.url()).pathname.endsWith(path.replace('{id}', encodeURIComponent(id)))),
    click(page, label),
  ]);
  expect(response.status(), key).toBe(200);
  const result = output.safeParse(await response.json());
  if (!result.success) throw new Error(key + ' did not return a valid receipt');
  return result.data as Output<K>;
}

export async function appoint(world: MultiActorWorld, admin: Page) {
  await admin.bringToFront();
  await click(admin, 'Review appointment');
  const appointment = await submit(admin, 'Confirm appointment', 'registerTenant');
  expect(appointment).toMatchObject({ tenantId: 'headrun', campusId: 'headrun-pilot' });
  await expect(admin.getByText('Appointment ' + appointment.appointmentId +
    ' · The administrator must sign in separately with MFA.')).toBeVisible();
  const tenant = await world.login('tenant');
  expect(tenant.ctx.mfaVerified).toBe(true);
  expect(tenant.ctx.authorities.every(a => a.role === 'tenant-admin')).toBe(true);
  return tenant;
}

export async function roster(world: MultiActorWorld, admin: Page) {
  await admin.bringToFront();
  await click(admin, 'Open duty roster');
  const path = '/_auth/admin/staff';
  return async (slotId: string, employeeId?: string) => {
    await admin.bringToFront();
    await admin.getByLabel('Duty station').selectOption(slotId);
    if (employeeId) {
      await admin.getByLabel('Verified employee').selectOption(employeeId);
      await click(admin, 'Review assignment');
    } else {
      await click(admin, 'Revoke duty');
    }
    await world.freshMfa(admin.getByLabel('Fresh authenticator code'));
    const refresh = admin.waitForResponse(r => r.url().endsWith(path) && r.request().method() === 'GET');
    const [response] = await Promise.all([
      admin.waitForResponse(r => r.url().endsWith(path) && r.request().method() === 'POST'),
      click(admin, employeeId ? 'Confirm assignment' : 'Confirm revocation'),
    ]);
    expect(response.status(), slotId).toBe(200);
    const result = staffResult.parse(await response.json());
    expect(result).toMatchObject({ slotId, action: employeeId ? 'ASSIGN' : 'REVOKE' });
    const current = staffRoster.parse(await (await refresh).json());
    const slot = current.slots.find(s => s.slotId === slotId);
    expect(slot?.lastOperationId).toBe(result.operationId);
    expect(slot?.assignment?.employmentId).toBe(employeeId);
    await expect(admin.getByText(employeeId ? /Duty assigned\./ : /Duty revoked\./)).toBeVisible();
    return result;
  };
}
