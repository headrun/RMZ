import { operations } from '@rmz/contracts';
import { apps, openScreens } from '../m4-guest-analytics-ui-audit/screens.ts';
import { expect, test } from '../world.ts';

test.use({ analytics: true });
test('Ten authenticated workspaces and a guard response reconcile with both synthetic destinations @desktop', async ({ world }) => {
  const pages = await openScreens(world);
  await pages.customer.bringToFront();
  await pages.customer.getByRole('button', { name: 'Send test SOS', exact: true }).click();
  await pages.security.bringToFront();
  await pages.security.getByRole('button', { name: 'Accept SOS', exact: true }).click();
  await pages.customer.bringToFront();
  await expect(pages.customer.getByRole('dialog').getByText('Acknowledged', { exact: true })).toBeVisible();
  const db = world.db.inspect('reporting');
  await expect.poll(async () => (await db.query('SELECT count(*)::integer AS total FROM interaction_receipts')).rows[0].total)
    .toBe(apps.length + 2);
  const events = await world.publications();
  expect(new Set(events.map(e => e.eventId)).size).toBe(events.length);
  for (const value of events) {
    const event = operations.recordClientInteraction.input.parse(value);
    expect(Object.keys(event).sort()).toEqual(['catalogueId', 'client', 'eventId', 'occurredAt', 'outcome', 'release']);
    expect(event.eventId).toMatch(/^[0-9a-f-]{36}$/);
    expect(event.release).toBe('synthetic-browser-1');
    expect(JSON.stringify(event)).not.toMatch(/@|phone|employee|pilot-|visitorId|grantId|sessionId|[?]/i);
  }
  expect(events.filter(e => e.catalogueId === 'workspace.view' && e.outcome === 'VIEWED').map(e => e.client).sort())
    .toEqual([...apps].sort());
  expect(events.filter(e => e.outcome === 'SUCCEEDED').map(e => [e.client, e.catalogueId]).sort()).toEqual([
    ['customer', 'action.createIncident'], ['security', 'action.acceptIncident'],
  ]);
  const { rows } = await db.query(`SELECT sink, SUM(matched_unique)::integer AS total FROM analytics_checkpoints
    WHERE tenant_id='headrun' AND campus_id='headrun-pilot' GROUP BY sink ORDER BY sink`);
  expect(rows).toEqual([{ sink: 'native-bigquery', total: events.length }, { sink: 'rmz-consumer', total: events.length }]);
});
