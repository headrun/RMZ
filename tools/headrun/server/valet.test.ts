import assert from 'node:assert/strict';
import { test } from 'node:test';
import { operations, type OperationName, type Output } from '@rmz/contracts';
import type { Page } from 'playwright';
import { withPilotBrowser } from './fixture.ts';

const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: true });
const click = (page: Page, name: string | RegExp) => button(page, name).click();
const path = (portal: string, op: OperationName, id = '') =>
  '/_pilot/' + portal + operations[op].path.replace('{id}', encodeURIComponent(id));

test('Employee and valet retain custody on an incorrect PIN, then confirm one return and clear the vehicle',
  { timeout: 180_000 }, async () => {
    await withPilotBrowser({ port: 38236, slugs: ['customer', 'parking-valet'] }, async ({ login, db, httpErrors }) => {
      const writes: string[] = [];
      const pinReads: string[] = [];
      function observe(page: Page) {
        page.on('request', request => {
          const { pathname } = new URL(request.url());
          if (!pathname.startsWith('/_pilot/')) return;
          if (request.method() === 'POST') writes.push(pathname);
          if (pathname.endsWith('/pin')) pinReads.push(pathname);
        });
      }
      async function perform<K extends OperationName>(page: Page, label: string | RegExp, op: K, id = ''): Promise<Output<K>> {
        const target = path(page === employee ? 'customer' : 'parking-valet', op, id);
        const [response] = await Promise.all([
          page.waitForResponse(r => r.request().method() === operations[op].method && new URL(r.url()).pathname === target),
          click(page, label),
        ]);
        assert.equal(response.status(), 200, op);
        const parsed = operations[op].output.safeParse(await response.json());
        assert(parsed.success, op + ' response did not match its contract');
        return parsed.data as Output<K>;
      }

      // Inspect only counts and revisions. The PIN and vehicle data remain encrypted.
      const mobility = db.inspect('mobility');
      async function checkRecords(dropoffs: number, parking: number, pins: number) {
        const { rows } = await mobility.query(`SELECT
          coalesce(array_agg(version::int) FILTER (WHERE kind = 'dropoffs'), '{}') AS dropoffs,
          coalesce(array_agg(version::int) FILTER (WHERE kind = 'parking'), '{}') AS parking,
          count(*) FILTER (WHERE kind = 'pin')::int AS pins
          FROM (SELECT split_part(collection, '_', 2) AS kind, version FROM rmz_records
            WHERE tenant_id = 'headrun' AND campus_id = 'headrun-pilot'
              AND split_part(collection, '_', 1) = 'mobility') AS records`);
        assert.deepEqual(rows, [{ dropoffs: [dropoffs], parking: parking ? [parking] : [], pins }]);
      }

      const { page: employee, ctx: owner } = await login('customer');
      assert(owner.authorities.some(a => a.role === 'employee' && a.resource === 'parking-a'));
      observe(employee);
      await employee.getByRole('tab', { name: 'Campus', exact: true }).click();
      await click(employee, 'Travel & parking');
      await click(employee, /^Parking & EV,/);
      await employee.getByText('No parking sessions yet').waitFor();
      await click(employee, 'Valet drop-off');
      const terms = employee.getByRole('checkbox', { name: 'Accept valet terms' });
      await terms.waitFor();
      assert(await button(employee, 'Confirm drop-off').isDisabled());
      await terms.click();
      const drop = await perform(employee, 'Confirm drop-off', 'requestValetDropoff');
      assert.equal(drop.state, 'REQUESTED');
      await employee.getByText(/Drop-off requested ·/).waitFor();
      await checkRecords(1, 0, 0);

      const { page: valet, ctx: duty } = await login('parking-valet');
      assert(duty.authorities.some(a => a.role === 'valet' && a.resource === 'parking-a' && a.shiftId === 'shift-valet'));
      observe(valet);
      await click(valet, 'Check plate for ' + drop.vehicleId);
      const match = await perform(valet, /^Vehicle [A-H]$/, 'identifyParkingVehicle');
      assert.equal(match.vehicleId, drop.vehicleId);
      await valet.getByLabel(/^Select bay /).first().click();
      const ticket = await perform(valet, 'Take valet custody', 'openParkingSession');
      assert.equal(ticket.vehicleId, drop.vehicleId);
      assert(ticket.service.mode === 'VALET' && ticket.service.custody.state === 'PARKED');
      await valet.getByText(/Keys in custody/).waitFor();
      await checkRecords(2, 1, 1);

      await employee.bringToFront();
      await click(employee, 'Refresh drop-offs');
      await click(employee, /^View valet parking/);
      const requested = await perform(employee, 'Request valet return', 'requestValetReturn', ticket.id);
      assert.equal(requested.id, ticket.id);
      assert(requested.service.mode === 'VALET' && requested.service.custody.state === 'REQUESTED');
      await employee.getByText(/The return PIN will be available/).waitFor();
      assert.equal(await button(employee, 'Show return PIN').count(), 0);
      await checkRecords(2, 2, 1);
      await valet.bringToFront();
      await click(valet, 'Retrieve · ' + ticket.bayId);
      const field = valet.getByLabel('Owner PIN', { exact: true });
      await button(valet, 'Mark vehicle ready').waitFor();
      assert.equal(await field.count(), 0);
      const ready = await perform(valet, 'Mark vehicle ready', 'markValetReady', ticket.id);
      assert.equal(ready.id, ticket.id);
      assert(ready.service.mode === 'VALET' && ready.service.custody.readyAt);
      await field.waitFor();
      await checkRecords(2, 3, 1);

      await employee.bringToFront();
      await button(employee, 'Show return PIN').waitFor();
      assert.deepEqual(pinReads, []);
      await click(employee, 'Show return PIN');
      await button(employee, 'Hide return PIN').waitFor();
      const display = employee.getByText(/^\d{6}$/);
      const enter = (pin: string) => field.fill(pin).catch(() => { throw new Error('Could not enter owner PIN'); });
      const confirm = 'Verify PIN and return';
      const handback = path('parking-valet', 'returnValetVehicle', ticket.id);
      // Avoid logging the credential, including in Playwright failure messages.
      const pin = await display.innerText().catch(() => { throw new Error('Missing unique return PIN'); });
      await enter(String((Number(pin[0]) + 1) % 10) + pin.slice(1));
      const [declined] = await Promise.all([
        valet.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === handback),
        click(valet, confirm),
      ]);
      assert.equal(declined.status(), 403);
      await valet.getByText(/Return declined/).waitFor();
      assert(await field.inputValue() === '', 'Discard the rejected PIN');
      // The failed attempt is durable, while the one-time credential remains valid.
      await checkRecords(2, 4, 1);
      await enter(pin);
      const done = await perform(valet, confirm, 'returnValetVehicle', ticket.id);
      assert.equal(done.id, ticket.id);
      assert(done.service.mode === 'VALET' && done.service.custody.state === 'RETURNED');
      assert.equal(done.version, ready.version + 1);
      await valet.getByText('Return confirmed', { exact: true }).waitFor();
      await valet.getByText(/Release the keys once/).waitFor();
      await valet.getByText('Receive vehicle', { exact: true }).waitFor();
      assert.equal(await field.count(), 0);
      assert.equal(await button(valet, 'Clear vehicle').count(), 0);
      const stale = valet.getByText(/Current details are unavailable/);
      assert.equal(await stale.count(), 0);
      await employee.getByText('Returned', { exact: true }).first().waitFor();
      assert.equal(await display.count(), 0);
      assert.equal(await button(employee, /^(Show|Hide) return PIN/).count(), 0);
      await click(valet, 'Back to requests');
      await valet.getByText(/No requests on this page/).waitFor();
      assert.equal(await button(valet, /^Retrieve ·/).count(), 0);
      assert.equal(await stale.count(), 0);
      await checkRecords(2, 5, 0);
      assert.deepEqual(pinReads, [path('customer', 'getValetPin', ticket.id)]);
      assert.deepEqual(writes, [
        path('customer', 'requestValetDropoff'), path('parking-valet', 'identifyParkingVehicle'),
        path('parking-valet', 'openParkingSession'), path('customer', 'requestValetReturn', ticket.id),
        path('parking-valet', 'markValetReady', ticket.id), handback, handback,
      ]);
      assert.deepEqual(httpErrors, [{ slug: 'parking-valet', status: 403, path: handback }]);
    });
  });
