import assert from 'node:assert/strict';
import { test } from 'node:test';
import { operations } from '@rmz/contracts';
import { withPilotBrowser } from './fixture.ts';

test('Employee sees the on-duty guard acknowledge the same one-tap test SOS without a location',
  { timeout: 180_000 }, async () => {
    await withPilotBrowser({ port: 18841, slugs: ['customer', 'security'] }, async ({ login, db, httpErrors }) => {
      const { page: employee, ctx: reporter } = await login('customer');
      const { page: guard, ctx: duty } = await login('security');
      assert(reporter.sessionId !== duty.sessionId);
      assert(duty.authorities.some(a => a.role === 'guard' && a.shiftId && a.resource === 'gate-a'));
      await guard.getByText('No active calls for this shift.', { exact: true }).waitFor();

      await employee.bringToFront();
      const { createIncident, acceptIncident, getIncident } = operations;
      const create = '/_pilot/customer' + createIncident.path;
      const [submitted] = await Promise.all([
        employee.waitForResponse(r => r.request().method() === createIncident.method && new URL(r.url()).pathname === create),
        employee.getByRole('button', { name: 'Send test SOS', exact: true }).click(),
      ]);
      assert.equal(submitted.status(), 200);
      const opened = createIncident.output.safeParse(await submitted.json());
      assert(opened.success && opened.data.state === 'OPEN');
      const { incidentId, version } = opened.data;
      const panel = employee.getByRole('dialog', { name: 'Test SOS', exact: true });
      await panel.getByText('Test only · No emergency response').waitFor();
      await panel.getByText('Waiting for acknowledgement').waitFor();
      await panel.getByText('No current landmark').waitFor();

      await guard.bringToFront();
      await guard.getByText('Incident ' + incidentId, { exact: true }).waitFor();
      const accept = '/_pilot/security' + acceptIncident.path.replace('{id}', encodeURIComponent(incidentId));
      const detail = '/_pilot/customer' + getIncident.path.replace('{id}', encodeURIComponent(incidentId));
      const [receipt, refreshed] = await Promise.all([
        guard.waitForResponse(r => r.request().method() === acceptIncident.method && new URL(r.url()).pathname === accept),
        employee.waitForResponse(async r => {
          if (r.status() !== 200 || r.request().method() !== getIncident.method || new URL(r.url()).pathname !== detail) return false;
          const result = getIncident.output.safeParse(await r.json());
          return result.success && result.data.state === 'ACKNOWLEDGED';
        }),
        guard.getByRole('button', { name: 'Accept SOS', exact: true }).click().then(() => employee.bringToFront()),
      ]);
      assert.equal(receipt.status(), 200);
      const accepted = acceptIncident.output.safeParse(await receipt.json());
      assert(accepted.success && accepted.data.incidentId === incidentId && accepted.data.state === 'ACKNOWLEDGED' &&
        accepted.data.version > version && !accepted.data.location);
      await guard.getByText('Location unavailable. Radio the control room for a landmark or floor.').waitFor();
      const current = getIncident.output.safeParse(await refreshed.json());
      assert(current.success && current.data.incidentId === incidentId && current.data.version === accepted.data.version);
      assert.deepEqual(current.data.history.map(row => row.event), ['OPENED', 'ACCEPTED']);
      assert(current.data.history.every(row => !row.dutyId));
      await panel.getByText('Acknowledged', { exact: true }).waitFor();
      await panel.getByText('Accepted', { exact: true }).waitFor();

      const created = await db.inspect('access-and-safety').query(`SELECT envelope->'data' AS payload FROM outbox_events
        WHERE tenant_id='headrun' AND campus_id='headrun-pilot' AND event_type='incident.created'`);
      assert.deepEqual(created.rows, [{ payload: { incidentId } }]);
      assert.deepEqual(httpErrors, []);
    });
  });
