import assert from 'node:assert/strict';
import { test } from 'node:test';
import { operations } from '@rmz/contracts';
import type { Page } from 'playwright';
import { PNG } from 'pngjs';
import { withPilotBrowser } from '../server/fixture.ts';
import { image, uploaded } from './contracts.ts';
import { picture } from './fixtures.ts';

const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: true });
const visible = (page: Page, text: string) => page.getByText(text, { exact: true }).waitFor();

async function choose(page: Page, portal: 'customer' | 'facilities', label: string, red: number) {
  const upload = page.waitForResponse(response => response.request().method() === 'POST' &&
    new URL(response.url()).pathname === '/_pilot/' + portal + '/media/upload');
  const [dialog] = await Promise.all([page.waitForEvent('filechooser'), button(page, label).click()]);
  await dialog.setFiles({ name: 'synthetic-private.png', mimeType: 'image/png', buffer: picture(red) });
  const response = await upload;
  assert.equal(response.status(), 200);
  const body = response.request().postDataJSON();
  assert(!JSON.stringify(body).includes('synthetic-private'));
  assert(!Buffer.from(body.png, 'base64').includes('synthetic-marker'));
  return uploaded.parse(await response.json()).reference;
}

async function preview(page: Page, portal: 'customer' | 'facilities', label: string, reference: string, red: number) {
  const [response] = await Promise.all([
    page.waitForResponse(result => result.request().method() === 'POST' &&
      new URL(result.url()).pathname === '/_pilot/' + portal + '/media/read'),
    button(page, label).click(),
  ]);
  assert.equal(response.status(), 200);
  assert.equal(response.request().postDataJSON().reference, reference);
  const pixels = PNG.sync.read(Buffer.from(image.parse(await response.json()).png, 'base64'));
  assert.deepEqual(pixels.data, PNG.sync.read(picture(red)).data);
  assert.match(response.headers()['cache-control'], /private, no-store/);
}

test('private report and completion photos travel between requester and assigned Facilities technician',
  { timeout: 180_000 }, async () => {
    await withPilotBrowser({ port: 18934, slugs: ['customer', 'front-office', 'facilities'] },
      async ({ login, httpErrors }) => {
        const title = 'Test meeting room lamp';
        const { page: employee } = await login('customer');
        await employee.getByRole('tab', { name: 'Campus', exact: true }).click();
        await button(employee, 'Help & support').click();
        await button(employee, /^Repairs,/).click();
        await button(employee, 'Location, Choose a location').click();
        await button(employee, 'Choose location, Meeting room A').click();
        await employee.getByLabel('What needs fixing?', { exact: true }).fill(title);
        await employee.getByLabel('Details', { exact: true }).fill('Synthetic photo of the light');
        const report = await choose(employee, 'customer', 'Choose repair photo', 64);
        await visible(employee, 'Photo uploaded for this report.');
        const create = operations.createServiceRequest;
        const [opened] = await Promise.all([
          employee.waitForResponse(result => result.request().method() === create.method &&
            new URL(result.url()).pathname === '/_pilot/customer' + create.path),
          button(employee, 'Submit repair request').click(),
        ]);
        assert.equal(opened.status(), 200);
        assert.equal(opened.request().postDataJSON().photoRef, report);
        const { id } = create.output.parse(await opened.json());
        await button(employee, 'View progress for ' + title).click();
        await visible(employee, 'Request ' + id.slice(-8));

        const { page: lobby } = await login('front-office', undefined, 'lobby-manager');
        await button(lobby, 'View request ' + title).click();
        await button(lobby, 'Tower A technician').click();
        await button(lobby, 'High').click();
        await button(lobby, 'Assign repair').click();
        await visible(lobby, 'Repair assigned to Facilities.');

        const { page: tech } = await login('facilities');
        await button(tech, 'Open ' + title + ', room-a, High priority, Assigned').click();
        await preview(tech, 'facilities', 'View report photo', report, 64);
        await visible(tech, 'Reported location · Private');
        await tech.getByLabel('Progress notes', { exact: true }).fill('Checking the light');
        await button(tech, 'Save progress').click();
        await tech.getByLabel('What did you fix?', { exact: true }).fill('Light repaired');
        const work = await choose(tech, 'facilities', 'Upload a work photo', 99);
        assert.notEqual(work, report);
        await visible(tech, 'Repair evidence · Private');
        const close = operations.closeRepair;
        const [closed] = await Promise.all([
          tech.waitForResponse(result => result.request().method() === close.method &&
            new URL(result.url()).pathname === '/_pilot/facilities' + close.path.replace('{id}', id)),
          button(tech, 'Close repair').click(),
        ]);
        assert.equal(closed.status(), 200);
        assert.equal(closed.request().postDataJSON().repairPhotoRef, work);
        assert.equal(close.output.parse(await closed.json()).state, 'CLOSED');
        await employee.bringToFront();
        await visible(employee, 'Light repaired');
        await preview(employee, 'customer', 'View work photo', work, 99);
        await employee.getByLabel('Work photo', { exact: true }).first().waitFor();
        assert.deepEqual(httpErrors, []);
      });
  });
