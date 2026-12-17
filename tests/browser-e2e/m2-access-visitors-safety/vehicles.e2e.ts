/// <reference path="../../../tools/headrun/portals/visitor/qrcode.d.ts" />
import type { Page } from 'playwright/test';
import { create } from 'qrcode';
import { expect, test } from '../world.ts';
import { button, perform, response, scan } from './actions.ts';

// The only simulated device here is the external carrier's QR display.
// Send its image through the same file chooser and decoder as a campus pass.
async function presentDriver(guard: Page, reference: string) {
  const { size, data } = create('pilot-' + reference).modules;
  const png = await guard.evaluate(({ size, modules }) => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = (size + 8) * 6;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = 'black';
    modules.forEach((dark, i) => {
      if (dark) ctx.fillRect((4 + i % size) * 6, (4 + Math.floor(i / size)) * 6, 6, 6);
    });
    return canvas.toDataURL().split(',')[1];
  }, { size, modules: Array.from(data) });
  const buffer = Buffer.from(png, 'base64');
  try { await scan(guard, buffer); } finally { buffer.fill(0); }
}

test('Security matches a cab and courier to live bookings and rejects a revoked courier @phone', async ({ world }) => {
  const { page: employee } = await world.login('customer');
  const { page: guard } = await world.login('security');
  await employee.getByRole('tab', { name: 'Campus' }).click();
  await button(employee, 'Visitors & parcels').click();
  await employee.getByRole('button', { name: /^Visitors,/ }).click();
  await button(employee, 'Cab or courier').click();
  const booking = employee.getByLabel('Pilot booking number');
  for (const [kind, number, driver] of [
    ['cab', '3', '864efe87-1e34-41b0-a3e8-b4329283465a'],
    ['courier', '4', 'fce03181-bd96-4af1-8e0a-e132821b1e18'],
    ['courier', '5', 'a4e94e39-d40a-42c2-bede-878bddb8dd91'],
  ]) {
    if (kind === 'courier') await button(employee, 'Courier').click();
    await booking.fill(number);
    const permit = await perform(employee, 'preapproveVehicleVisit', 'Pre-approve ' + kind);
    expect(permit).toMatchObject({ gateId: 'gate-a', kind: kind.toUpperCase(), state: 'APPROVED' });
    const row = guard.getByText('Permit ' + permit.id);
    await expect(row).toBeVisible();
    await expect(button(guard, 'Admit vehicle')).toHaveCount(0);
    if (number === '5') {
      const revoked = await perform(employee, 'revokeVehiclePreapproval', 'Revoke courier permit');
      expect(revoked).toMatchObject({ id: permit.id, state: 'REVOKED' });
      world.expectHTTP(guard, 403, /\/passes\/validate$/);
      const [denial] = await Promise.all([response(guard, 'validateCampusPass'), presentDriver(guard, driver)]);
      expect(denial.status()).toBe(403);
      await expect(guard.getByText('Access denied', { exact: true })).toBeVisible();
    } else {
      const decision = await perform(guard, 'validateCampusPass', () => presentDriver(guard, driver));
      expect(decision).toMatchObject({ kind: permit.kind, purpose: 'GATE' });
      await expect(guard.getByText('Vehicle approval matched for this gate and time.')).toBeVisible();
      const grant = await perform(guard, 'admitPreapprovedVehicle', 'Admit vehicle');
      expect(grant).toMatchObject({ id: permit.id, kind: permit.kind, state: 'ADMITTED', version: permit.version + 1 });
      await expect(guard.getByText(/^Vehicle admission confirmed/)).toBeVisible();
    }
    await expect(row).toHaveCount(0);
    await expect(button(guard, 'Admit vehicle')).toHaveCount(0);
  }
});
