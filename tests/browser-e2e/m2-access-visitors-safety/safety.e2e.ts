import { operations } from '@rmz/contracts';
import { expect, test } from '../world.ts';
import { button, perform, response } from './actions.ts';

test.use({ analytics: true });

for (const caller of ['visitor', 'customer'] as const) {
  test(caller + ' SOS with manual location, supervisor escalation, response time and closure @phone', async ({ world }) => {
    const { page: owner } = await world.login(caller);
    const { page: guard, ctx } = await world.login('security');
    const admin = await world.admin();
    await admin.getByRole('combobox', { name: 'Workspace' }).selectOption({ label: 'Security overview' });
    await expect(admin.getByText('No incidents on this page.')).toBeVisible();
    await expect(guard.getByText('No active calls for this shift.')).toBeVisible();
    expect(ctx.authorities.every(a => a.role === 'guard' && a.shiftId &&
      !a.permissions.includes(operations.getSecurityOverview.permission) &&
      !a.permissions.includes(operations.createEmergencyBroadcast.permission))).toBe(true);
    await expect(guard.getByText(/Campus coverage|Review alert|Daily security report/)).toHaveCount(0);

    const visitor = caller === 'visitor';
    const opened = await perform(owner, 'createIncident', visitor ? 'SOS' : 'Send test SOS');
    expect(opened.state).toBe('OPEN');
    const id = opened.incidentId;
    await expect(owner.getByText(visitor ? /Waiting for a responder/ : 'Waiting for acknowledgement')).toBeVisible();
    await expect(admin.getByText('Awaiting acknowledgement', { exact: true })).toBeVisible();
    const timer = admin.getByRole('timer', { name: 'Elapsed time since SOS' });
    await expect(timer).toHaveText(/^\d+ seconds? elapsed$/);
    const elapsed = async () => Number.parseInt(await timer.innerText(), 10);
    await expect.poll(elapsed).toBeGreaterThan(await elapsed());
    await expect(guard.getByText('Incident ' + id, { exact: true })).toBeVisible();
    await expect(admin.getByText('No verified location. Use the staffed response channel.')).toBeVisible();
    const landmark = visitor ? 'Courtyard entrance' : 'Lobby reception';
    await owner.getByLabel(visitor ? 'Floor or nearby landmark' : 'Pilot landmark').fill(landmark);
    await perform(owner, 'updateIncidentLocation', visitor ? 'Share landmark' : 'Update landmark');
    await expect(admin.getByText(new RegExp('^' + landmark + ' · '))).toBeVisible();
    const escalated = await perform(admin, 'recordIncidentResponse', 'Escalate ' + id);
    expect(escalated.escalationLevel).toBe(1);
    await expect(admin.getByText('Escalation recorded at level 1.')).toBeVisible();
    // The guard's automatic poll can finish ahead of the portal. Revalidate
    // through the visible control and verify the accepted version below.
    const refresh = button(guard, 'Refresh SOS');
    await expect(refresh).toBeEnabled();
    const [updated] = await Promise.all([response(guard, 'listIncidentAlerts'), refresh.click()]);
    expect([200, 304]).toContain(updated.status());
    await expect(refresh).toBeEnabled();
    const accepted = await perform(guard, 'acceptIncident', 'Accept SOS');
    expect(accepted).toMatchObject({ incidentId: id, state: 'ACKNOWLEDGED', escalationLevel: 1,
      version: escalated.version + 1, location: { landmark, source: 'MANUAL' } });
    await expect(guard.getByText(landmark, { exact: true })).toBeVisible();
    await expect(owner.getByText(visitor ? 'A responder has acknowledged your request.' : 'Acknowledged', { exact: true })).toBeVisible();
    await expect(admin.getByText(/^\d+ seconds$/)).toBeVisible();
    await expect(timer).toHaveCount(0);
    const arrived = await perform(guard, 'recordIncidentResponse', 'Mark arrival');
    expect(arrived).toMatchObject({ incidentId: id, state: 'ON_SCENE' });
    await expect(admin.getByText(/^On scene$/i)).toBeVisible();
    await button(guard, 'Close incident').click();
    const closed = await perform(guard, 'recordIncidentResponse', 'Resolved');
    expect(closed).toMatchObject({ incidentId: id, state: 'CLOSED' });
    await expect(guard.getByText('No active calls for this shift.')).toBeVisible();
    await expect(admin.getByText('Closed', { exact: true })).toBeVisible();
    await expect(owner.getByText(visitor ? 'The response has ended.' : 'Closed', { exact: true }).first()).toBeVisible();
    await admin.getByText('Response history', { exact: true }).click();
    for (const step of ['Opened', 'Located', 'Escalated', 'Accepted', 'Arrived', 'Closed']) {
      await expect(admin.getByText(new RegExp('^' + step + ' · '))).toBeVisible();
    }
    await expect(button(admin, 'Escalate ' + id)).toHaveCount(0);
    await world.verifyActions([caller, 'createIncident'], ['security', 'acceptIncident']);
  });
}

test('Supervisor sees the guard complete both assigned checkpoints @desktop', async ({ world }) => {
  const { page: guard } = await world.login('security');
  const admin = await world.admin();
  await admin.getByRole('combobox', { name: 'Workspace' }).selectOption({ label: 'Security overview' });
  await expect(admin.getByText('On duty · north-a')).toBeVisible();
  const first = await perform(guard, 'recordPatrolCheckpoint', 'Verify stop north-a');
  expect(first.remainingCheckpointIds).toEqual(['lobby-a']);
  await expect(guard.getByText('1 stop remaining')).toBeVisible();
  const last = await perform(guard, 'recordPatrolCheckpoint', 'Verify stop lobby-a');
  expect(last.remainingCheckpointIds).toEqual([]);
  expect(last.completedAt).toBeTruthy();
  await expect(guard.getByText(/^Patrol completed at/)).toBeVisible();
  await button(admin, 'Inspect patrol-a').click();
  await expect(admin.getByText('Remaining checkpoints · None')).toBeVisible();
  const finished = await admin.evaluate(time => new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short',
  }).format(new Date(time)), last.completedAt!);
  await expect(admin.getByText('Completed ' + finished, { exact: true })).toBeVisible();
  await world.verifyActions(['security', 'recordPatrolCheckpoint']);
  await expect(guard.getByRole('button', { name: /^Verify stop / })).toHaveCount(0);
});
