import type { Page } from 'playwright/test';
import { expect, type Device, type MultiActorWorld, type Slug } from '../world.ts';
import { button } from './invitation.ts';

export const apps = [
  'customer', 'admin', 'partner', 'visitor', 'security', 'delivery-runner',
  'facilities', 'parking-valet', 'front-office', 'tenant',
] as const satisfies readonly Slug[];

export async function openScreens(world: MultiActorWorld, device?: Device) {
  const pages = {} as Record<Slug, Page>;
  for (const app of apps) {
    const duty = app === 'front-office' ? 'Lobby manager' : app === 'parking-valet' ? 'Parking' : undefined;
    const { page } = await world.login(app, { device, duty });
    pages[app] = page;
    const ready = {
      customer: button(page, 'Send test SOS'),
      admin: page.getByRole('combobox', { name: 'Workspace' }),
      partner: button(page, 'Orders'),
      visitor: page.getByText(/Waiting for reception check-in/),
      security: page.getByText('No active calls for this shift.'),
      'delivery-runner': button(page, 'Claim delivery'),
      facilities: page.getByText('My repairs', { exact: true }),
      'parking-valet': button(page, 'Read plate'),
      'front-office': page.getByText('No requests in this tower.'),
      tenant: page.getByRole('heading', { name: 'Welcome your team' }),
    } satisfies Record<Slug, unknown>;
    await expect(ready[app]).toBeVisible();
  }
  return pages;
}
