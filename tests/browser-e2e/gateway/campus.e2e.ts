import { operations } from '@rmz/contracts';
import type { Page } from 'playwright/test';
import { expect, test, type MultiActorWorld } from '../world.ts';

test.use({ campusDuty: true });
const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: true });
async function campus(world: MultiActorWorld) {
  const admin = await world.admin();
  await admin.getByRole('combobox', { name: 'Workspace' }).selectOption({ label: 'Site administration · headrun-pilot' });
  await expect(admin.getByLabel('Approved campaign')).toBeVisible();
  await expect(button(admin, 'Refresh reviews')).toHaveCount(0);
  return admin;
}

test('An MFA campus administrator sends one drill to an active guest and an employee @desktop', async ({ world }) => {
  const { page: person } = await world.login('customer');
  const { page: visitor } = await world.login('visitor');
  await expect(visitor.getByText(/Waiting for reception check-in/)).toBeVisible();
  const admin = await campus(world);
  const message = 'Exercise only. Meet on the east lawn.';
  await expect(visitor.getByText(message, { exact: false })).toHaveCount(0);
  await expect(person.getByText(message)).toHaveCount(0);
  await admin.getByLabel('Approved campaign').fill('assembly-practice');
  await admin.getByLabel('Approved template').fill('east-lawn');
  await admin.getByLabel('Template version').fill('1');
  await button(admin, 'Review alert').click();
  const [sent] = await Promise.all([
    admin.waitForResponse(r => r.url().endsWith(operations.createEmergencyBroadcast.path)),
    button(admin, 'Confirm drill').click(),
  ]);
  expect(sent.status()).toBe(200);
  const alert = operations.createEmergencyBroadcast.output.parse(await sent.json());
  expect(alert).toMatchObject({ kind: 'DRILL', state: 'QUEUED' });
  const [status] = await Promise.all([
    admin.waitForResponse(r => r.url().endsWith(operations.getEmergencyBroadcast.path.replace('{id}', alert.broadcastId))),
    button(admin, 'Check delivery').click(),
  ]);
  const summary = operations.getEmergencyBroadcast.output.parse(await status.json());
  expect(summary.broadcastId).toBe(alert.broadcastId);
  expect((await world.deliveries()).filter(r => r.channel !== 'EMAIL')).toEqual([
    { channel: 'SMS', accepted: 1, effects: 1 }, { channel: 'PUSH', accepted: 1, effects: 1 },
  ]);
  expect(summary.cohorts.map(c => [c.cohort, c.intended])).toEqual([['PILOT', 1], ['LEGACY', 0], ['ACTIVE_VISITOR', 1]]);
  await expect(visitor.getByText('Drill · ' + message)).toBeVisible();
  await person.bringToFront();
  await expect(person.getByText(message)).toBeVisible();
  await button(person, /Practice drill/).filter({ hasText: message }).click();
  const [receipt] = await Promise.all([
    person.waitForResponse(r => r.url().endsWith(operations.acknowledgeCampusAlert.path.replace('{id}', alert.broadcastId))),
    person.getByRole('dialog').getByText(message, { exact: true }).locator('..').getByRole('button', { name: 'Acknowledge drill' }).click(),
  ]);
  expect(operations.acknowledgeCampusAlert.output.parse(await receipt.json()).id).toBe(alert.broadcastId);
});

test('Campus timetable revision reaches the employee shuttle panel @desktop', async ({ world }) => {
  const { page } = await world.login('customer');
  const admin = await campus(world);
  await page.getByRole('tab', { name: 'Campus', exact: true }).click();
  await button(page, 'Travel & parking').click();
  const schedule = operations.listShuttleTimetables;
  const read = () => page.waitForResponse(r => new URL(r.url()).pathname.endsWith(schedule.path) && r.ok());
  const [before] = await Promise.all([read(), button(page, /^Shuttles,/).click()]);
  const [line] = schedule.output.parse(await before.json()).timetables;
  expect(line.version).toBe(1);
  await admin.getByText('Tower A to North Gate · Version 1').click();
  // Add a nearer departure even when the last scheduled bus has left for the week.
  const time = new Date(Date.now() + 19_800_000 + 15 * 60_000);
  time.setUTCSeconds(0, 0);
  if (time.getUTCMinutes() === 0) time.setUTCMinutes(1);
  const first = time.toISOString().slice(0, 16);
  const second = new Date(time.getTime() + 600_000).toISOString().slice(0, 16);
  await admin.getByLabel('stop-a', { exact: true }).first().fill(first);
  await admin.getByLabel('stop-b', { exact: true }).first().fill(second);
  // Observe the standing foreground subscription. A manual refresh could
  // conceal a broken revision observer.
  const revision = page.waitForResponse(async r => {
    if (!new URL(r.url()).pathname.endsWith(schedule.path) || r.status() !== 200) return false;
    const response = schedule.output.parse(await r.json());
    return response.timetables.some(row => row.id === line.id && row.version === line.version + 1);
  });
  const [response] = await Promise.all([
    admin.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(
      operations.publishShuttleTimetable.path.replace('{id}', line.id))),
    button(admin, 'Publish timetable').click(),
  ]);
  expect(response.status()).toBe(200);
  const updated = operations.publishShuttleTimetable.output.parse(await response.json());
  expect(updated.id).toBe(line.id);
  expect(updated.version).toBe(line.version + 1);
  await expect(admin.getByText(/published · Version 2/)).toBeVisible();
  await page.bringToFront();
  const after = await revision;
  const [current] = schedule.output.parse(await after.json()).timetables;
  expect(current).toEqual(updated);
  await expect(page.getByText(first.slice(11), { exact: true }).first()).toBeVisible();
  await expect(page.getByText(/North gate/i).filter({ hasText: second.slice(11) }).first()).toBeVisible();
});
