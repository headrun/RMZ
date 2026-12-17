import assert from 'node:assert/strict';
import { test } from 'node:test';
import { operations } from '@rmz/contracts';
import type { Page } from 'playwright';
import { withPilotBrowser } from './fixture.ts';

const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: true });
const visible = (page: Page, text: string) => page.getByText(text, { exact: true }).waitFor();

async function repair(page: Page, portal: 'customer' | 'front-office' | 'facilities', label: string,
  operation: 'createServiceRequest' | 'assignServiceRequest' | 'updateRepairProgress' | 'closeRepair', id = '') {
  const { method, path, output } = operations[operation];
  const expected = '/_pilot/' + portal + path.replace('{id}', encodeURIComponent(id));
  const [response] = await Promise.all([
    page.waitForResponse(r => r.request().method() === method && new URL(r.url()).pathname === expected),
    button(page, label).click(),
  ]);
  assert(response.ok(), operation + ' HTTP ' + response.status());
  const receipt = output.safeParse(await response.json());
  assert(receipt.success, operation + ' response did not match its contract');
  if (id) assert.equal(receipt.data.id, id);
  return receipt.data;
}

test('Employee tracks a repair through Front Office assignment, Facilities proof and requester feedback',
  { timeout: 180_000 }, async () => {
    await withPilotBrowser({ port: 18842, slugs: ['customer', 'front-office', 'facilities'] },
      async ({ login, db, httpErrors }) => {
        const title = 'Flickering ceiling light';
        const details = 'The light above the meeting table flickers.';
        const progress = 'Checking the light fitting';
        const resolution = 'Replaced the lamp and tested the switch.';
        const { page: employee, ctx } = await login('customer');
        const requester = ctx.authorities.find(a => a.role === 'employee' && a.resource === 'tower-a');
        assert(requester && requester.tenant === 'headrun' && requester.campus === 'headrun-pilot');
        await employee.getByRole('tab', { name: 'Campus', exact: true }).click();
        await button(employee, 'Help & support').click();
        await button(employee, /^Repairs,/).click();
        await button(employee, 'Location, Choose a location').click();
        await button(employee, 'Choose location, Meeting room A').click();
        await employee.getByLabel('What needs fixing?', { exact: true }).fill(title);
        await employee.getByLabel('Details', { exact: true }).fill(details);
        await button(employee, 'Attach sample photo').click();
        const opened = await repair(employee, 'customer', 'Submit repair request', 'createServiceRequest');
        const { id } = opened;
        assert.deepEqual([opened.state, opened.version, opened.towerId, opened.locationId], ['OPEN', 1, 'tower-a', 'room-a']);
        await button(employee, 'View progress for ' + title).click();
        await visible(employee, 'Request ' + id.slice(-8));
        await visible(employee, details);
        assert.equal(await button(employee, 'Send rating').count(), 0);

        const { page: lobby, ctx: desk } = await login('front-office', undefined, 'lobby-manager');
        assert(desk.authorities.some(a => a.role === 'lobby-manager' && a.resource === 'tower-a' && a.shiftId));
        await button(lobby, 'View request ' + title).click();
        await visible(lobby, details);
        await button(lobby, 'Tower A technician').click();
        await button(lobby, 'High').click();
        const assigned = await repair(lobby, 'front-office', 'Assign repair', 'assignServiceRequest', id);
        assert.deepEqual([assigned.state, assigned.version, assigned.priority], ['ASSIGNED', 2, 'HIGH']);
        await visible(lobby, 'Repair assigned to Facilities.');

        const { page: technician, ctx: duty } = await login('facilities');
        assert(duty.authorities.some(a => a.role === 'facilities' && a.resource === 'tower-a' && a.shiftId));
        await button(technician, 'Open ' + title + ', room-a, High priority, Assigned').click();
        await visible(technician, 'Reported location · Simulated photo');
        await technician.getByLabel('Progress notes', { exact: true }).fill(progress);
        const working = await repair(technician, 'facilities', 'Save progress', 'updateRepairProgress', id);
        assert.deepEqual([working.state, working.version], ['IN_PROGRESS', 3]);
        await employee.bringToFront();
        await visible(employee, 'Facilities assigned');
        await visible(employee, 'In progress');
        await visible(employee, progress);
        assert.equal(await button(employee, 'Send rating').count(), 0);

        await technician.bringToFront();
        await technician.getByLabel('What did you fix?', { exact: true }).fill(resolution);
        assert(await button(technician, 'Close repair').isDisabled());
        await button(technician, 'Attach repair proof').click();
        await visible(technician, 'Repair evidence · Simulated photo');
        const closed = await repair(technician, 'facilities', 'Close repair', 'closeRepair', id);
        assert.deepEqual([closed.state, closed.version], ['CLOSED', 4]);
        await visible(technician, 'Repair closed');
        await visible(technician, 'No rating yet');
        await employee.bringToFront();
        await visible(employee, 'Closed');
        await visible(employee, resolution);
        await button(employee, 'View work photo').click();
        await visible(employee, 'Facilities service · Simulated photo');
        await employee.getByRole('radio', { name: '4 stars' }).click();
        await button(employee, 'Send rating').click();
        await visible(employee, 'Rating recorded · 4 of 5');
        await button(technician, 'Refresh feedback').click();
        await visible(technician, '4.0 out of 5');
        await button(lobby, 'Refresh').click();
        await visible(lobby, 'room-a · High · Closed');
        await button(lobby, 'View request ' + title).click();
        await visible(lobby, 'Feedback · 4.0 / 5');

        const events = await db.inspect('workplace-services').query(`SELECT envelope->'data' AS notice
          FROM outbox_events WHERE tenant_id='headrun' AND campus_id='headrun-pilot'
          AND event_type='repair.closed' AND envelope->'data'->>'requestId'=$1`, [id]);
        assert.deepEqual(events.rows, [{ notice: { requestId: id, requesterId: requester.principal } }]);
        const ratings = await db.inspect('content-and-community').query(`SELECT score, actor_id, subject_id
          FROM content_ratings WHERE tenant_id='headrun' AND campus_id='headrun-pilot'
          AND kind='SERVICE' AND evidence_id=$1`, [id]);
        assert.deepEqual(ratings.rows, [{ score: 4, actor_id: requester.principal, subject_id: id }]);
        assert.deepEqual(httpErrors, []);
      });
  });
