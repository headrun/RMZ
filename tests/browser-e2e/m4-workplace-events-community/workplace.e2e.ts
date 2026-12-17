import { expect, test } from '../world.ts';
import { button, campus, click, field, receipt, visible } from './actions.ts';

test.use({ analytics: true });

test.use({ shortHolds: true });

test('Tower A repair reaches the assigned technician, requester and feedback recipients @portrait', async ({ world }) => {
  const { page: employee, ctx } = await world.login('customer');
  const requester = ctx.authorities.find(a => a.role === 'employee' && a.resource === 'tower-a');
  expect(requester).toMatchObject({ tenant: 'headrun', campus: 'headrun-pilot' });
  const title = 'Meeting room projector flickers';
  const detail = 'Screen flickers after switching on the projector.';
  await campus(employee, 'Help & support', /^Repairs,/);
  await click(employee, 'Location, Choose a location');
  await click(employee, 'Choose location, Meeting room A');
  await field(employee, 'What needs fixing?').fill(title);
  await field(employee, 'Details').fill(detail);
  await click(employee, 'Attach sample photo');
  const job = await receipt(employee, 'customer', 'createServiceRequest', 'Submit repair request');
  expect(job).toMatchObject({ state: 'OPEN', towerId: 'tower-a', locationId: 'room-a', version: 1 });
  await click(employee, 'View progress for ' + title);
  await visible(employee, 'Request ' + job.id.slice(-8));
  await expect(button(employee, 'Send rating')).toHaveCount(0);

  const { page: lobby, ctx: desk } = await world.login('front-office', { duty: 'Lobby manager' });
  expect(desk.authorities).toContainEqual(expect.objectContaining({ role: 'lobby-manager', resource: job.towerId }));
  await visible(lobby, 'headrun-pilot · headrun · tower-a');
  await expect.poll(() => Date.now()).toBeGreaterThan(Date.parse(job.dueAt));
  await click(lobby, 'Refresh');
  await visible(lobby, 'Tower overview refreshed.');
  await click(lobby, 'Overdue only');
  await visible(lobby, /^Overdue · Due /);
  await click(lobby, 'View request ' + title);
  await visible(lobby, detail);
  await expect(button(lobby, 'Assign repair')).toBeDisabled();
  await click(lobby, 'Tower A technician');
  await click(lobby, 'High');
  const assigned = await receipt(lobby, 'front-office', 'assignServiceRequest', 'Assign repair', job.id);
  expect(assigned).toMatchObject({ id: job.id, state: 'ASSIGNED', priority: 'HIGH', version: 2 });
  await visible(lobby, 'Repair assigned to Facilities.');

  const { page: tech, ctx: duty } = await world.login('facilities');
  expect(duty.authorities).toContainEqual(expect.objectContaining({ role: 'facilities', resource: job.towerId }));
  await click(tech, 'Open ' + title + ', room-a, High priority, Assigned');
  await visible(tech, 'Reported location · Simulated photo');
  const progress = 'Checking the projector cable.';
  const resolution = 'Replaced the cable and tested the projector.';
  await field(tech, 'Progress notes').fill(progress);
  expect(await receipt(tech, 'facilities', 'updateRepairProgress', 'Save progress', job.id))
    .toMatchObject({ id: job.id, state: 'IN_PROGRESS', version: 3 });
  await employee.bringToFront();
  await visible(employee, 'In progress');
  await visible(employee, progress);
  await expect(button(employee, 'Send rating')).toHaveCount(0);
  await tech.bringToFront();
  await field(tech, 'What did you fix?').fill(resolution);
  await expect(button(tech, 'Close repair')).toBeDisabled();
  await click(tech, 'Attach repair proof');
  await visible(tech, 'Repair evidence · Simulated photo');
  expect(await receipt(tech, 'facilities', 'closeRepair', 'Close repair', job.id))
    .toMatchObject({ id: job.id, state: 'CLOSED', version: 4 });
  await visible(tech, 'Repair closed');
  await visible(tech, 'No rating yet');
  await employee.bringToFront();
  await visible(employee, resolution);
  await click(employee, 'View work photo');
  await visible(employee, 'Facilities service · Simulated photo');
  await employee.getByRole('radio', { name: '4 stars' }).click();
  await click(employee, 'Send rating');
  await visible(employee, 'Rating recorded · 4 of 5');
  await expect(button(employee, 'Send rating')).toHaveCount(0);
  await click(tech, 'Refresh feedback');
  await visible(tech, '4.0 out of 5');
  await click(lobby, 'Refresh');
  await visible(lobby, 'No overdue requests on this page.');
  await expect(button(lobby, 'View request ' + title)).toHaveCount(0);
  await click(lobby, 'Overdue only');
  await visible(lobby, 'room-a · High · Closed');
  await click(lobby, 'View request ' + title);
  await visible(lobby, 'Feedback · 4.0 / 5');
  const notices = await world.db.inspect('workplace-services').query(
    `SELECT envelope->'data' AS payload FROM outbox_events WHERE tenant_id='headrun' AND campus_id='headrun-pilot'
      AND event_type='repair.closed' AND envelope->'data'->>'requestId'=$1`, [job.id]);
  expect(notices.rows).toEqual([{ payload: { requestId: job.id, requesterId: requester!.principal } }]);
  const ratings = await world.db.inspect('content-and-community').query(
    `SELECT score, actor_id, subject_id FROM content_ratings WHERE tenant_id='headrun' AND campus_id='headrun-pilot'
      AND kind='SERVICE' AND evidence_id=$1`, [job.id]);
  expect(ratings.rows).toEqual([{ score: 4, actor_id: requester!.principal, subject_id: job.id }]);
  await world.verifyActions(['front-office', 'assignServiceRequest'], ['facilities', 'updateRepairProgress']);
});

test('Lobby resolves a Help Desk ticket with a visible reply and retained history @landscape', async ({ world }) => {
  const { page: employee } = await world.login('customer');
  const subject = 'Weekend access hours';
  const question = 'When does the studio open on Saturday?';
  const answer = 'The studio opens at eight.';
  const resolution = 'Saturday opening hours confirmed.';
  await campus(employee, 'Help & support', /^Help desk,/);
  await field(employee, 'Subject').fill(subject);
  await field(employee, 'Message').fill(question);
  const ticket = await receipt(employee, 'customer', 'openHelpCase', 'Open ticket');
  expect(ticket).toMatchObject({ subject, state: 'OPEN', channel: 'TICKET', version: 1 });
  await visible(employee, 'Ticket · Open');
  const { page: desk } = await world.login('front-office', { duty: 'Lobby manager' });
  await click(desk, 'Help desk');
  await click(desk, 'Open conversation ' + subject);
  await visible(desk, question);
  await expect(button(desk, 'Resolve case')).toBeDisabled();
  await field(desk, 'Reply or resolution').fill(answer);
  expect(await receipt(desk, 'front-office', 'replyToHelpCase', 'Reply', ticket.id))
    .toMatchObject({ id: ticket.id, state: 'OPEN', version: 2 });
  await visible(desk, answer);
  await field(desk, 'Reply or resolution').fill(resolution);
  expect(await receipt(desk, 'front-office', 'resolveHelpCase', 'Resolve case', ticket.id))
    .toMatchObject({ id: ticket.id, state: 'RESOLVED', version: 3 });
  await visible(desk, 'Resolved');
  await expect(button(desk, 'Resolve case')).toHaveCount(0);
  await employee.bringToFront();
  await click(employee, 'Refresh conversation');
  await visible(employee, 'Ticket · Resolved');
  for (const text of [question, answer, resolution]) await visible(employee, text);
  await expect(button(employee, 'Send reply')).toHaveCount(0);
});
