import { operations } from '@rmz/contracts';
import { expect, test } from '../world.ts';

test('Employee sees the on-duty guard accept their own SOS @phone @landscape', async ({ world }) => {
  const { page: employee, ctx: owner } = await world.login('customer');
  const { page: guard, ctx } = await world.login('security', {
    device: world.info.project.name.endsWith('landscape') ? 'landscape' : 'phone',
  });
  expect(ctx.sessionId).not.toBe(owner.sessionId);
  await expect(guard.getByText('No active calls for this shift.')).toBeVisible();
  const [opened] = await Promise.all([
    employee.waitForResponse(r => r.url().endsWith(operations.createIncident.path) && r.request().method() === 'POST'),
    employee.getByRole('button', { name: 'Send test SOS', exact: true }).click(),
  ]);
  expect(opened.status()).toBe(200);
  const incident = operations.createIncident.output.parse(await opened.json());
  expect(incident.state).toBe('OPEN');
  const panel = employee.getByRole('dialog', { name: 'Test SOS', exact: true });
  await expect(panel.getByText('Waiting for acknowledgement')).toBeVisible();
  await expect(guard.getByText('Incident ' + incident.incidentId, { exact: true })).toBeVisible();
  const [accepted] = await Promise.all([
    guard.waitForResponse(r => r.url().endsWith(operations.acceptIncident.path.replace('{id}', incident.incidentId))),
    guard.getByRole('button', { name: 'Accept SOS', exact: true }).click(),
  ]);
  expect(accepted.status()).toBe(200);
  const result = operations.acceptIncident.output.parse(await accepted.json());
  expect(result.incidentId).toBe(incident.incidentId);
  expect(result.state).toBe('ACKNOWLEDGED');
  await employee.bringToFront();
  await expect(panel.getByText('Acknowledged', { exact: true })).toBeVisible();
  const events = await world.db.inspect('access-and-safety').query(
    "SELECT envelope->'data' AS payload FROM outbox_events WHERE tenant_id='headrun' AND campus_id='headrun-pilot' AND event_type='incident.created'");
  expect(events.rows).toEqual([{ payload: { incidentId: incident.incidentId } }]);
});
