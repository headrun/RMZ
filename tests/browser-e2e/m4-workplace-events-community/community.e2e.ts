import type { Page } from 'playwright/test';
import { expect, test } from '../world.ts';
import { button, campus, click, field, ist, receipt, select, visible } from './actions.ts';

type Format = 'NEWS' | 'POLL' | 'SURVEY' | 'GALLERY';

async function draft(admin: Page, title: string, kind: Format) {
  await select(admin, 'Workspace').selectOption({ label: 'Campus communications' });
  await admin.getByText('Open another publication', { exact: true }).click();
  await click(admin, 'Start another draft');
  await admin.getByLabel('Publication format').selectOption(kind);
  await field(admin, 'Headline').fill(title);
  await visible(admin, 'Unsaved preview');
}

async function publish(admin: Page, title: string, kind: Format) {
  const post = await receipt(admin, 'admin', 'createPublication', 'Save draft');
  expect(post).toMatchObject({ version: 1, state: 'DRAFT' });
  await expect(admin.getByRole('heading', { name: title, exact: true })).toBeVisible();
  await visible(admin, /headrun · headrun-pilot/);
  await field(admin, 'Publish at').fill(ist(-1));
  await field(admin, 'Remove at').fill(ist(60));
  const name = kind.toLowerCase();
  expect(await receipt(admin, 'admin', 'schedulePublication', 'Schedule ' + name, post.id))
    .toMatchObject({ version: 2, id: post.id, state: 'LIVE' });
  await visible(admin, 'Live');
  return post.id;
}

const community = (page: Page) => campus(page, 'Events & community', /^Community,/);

test('Campus news preview, publication, revision and withdrawal propagate to an open feed @desktop', async ({ world }) => {
  const { page: employee } = await world.login('customer');
  const admin = await world.admin();
  const title = 'Courtyard hours';
  const revised = 'Courtyard reopens early';
  const body = 'Gates open at 08:00 this Friday.';
  await draft(admin, title, 'NEWS');
  await field(admin, 'News').fill('Gates open at 09:00 this Friday.');
  const id = await publish(admin, title, 'NEWS');
  await community(employee);
  await expect(button(employee, 'Read more · ' + title)).toBeVisible();
  await admin.getByText('Revise publication', { exact: true }).click();
  await field(admin, 'Revised headline').fill(revised);
  await admin.getByRole('textbox', { name: 'Revised text' }).fill(body);
  expect(await receipt(admin, 'admin', 'revisePublication', 'Save revision', id))
    .toMatchObject({ id, version: 3, state: 'LIVE' });
  await employee.bringToFront();
  await click(employee, 'Read more · ' + revised);
  await visible(employee, body);
  await expect(button(employee, 'Read more · ' + title)).toHaveCount(0);
  expect(await receipt(admin, 'admin', 'withdrawPublication', 'Withdraw news', id))
    .toEqual({ id, version: 4, state: 'WITHDRAWN' });
  await visible(admin, 'Withdrawn · ' + id);
  await employee.bringToFront();
  await visible(employee, 'Publication unavailable');
  await expect(employee.getByText(body)).toHaveCount(0);
  await click(employee, 'Back to community');
  await expect(button(employee, 'Open poll · Help plan the next courtyard session')).toBeVisible();
  await expect(button(employee, 'Read more · ' + revised)).toHaveCount(0);
});

for (const kind of ['POLL', 'SURVEY'] as const) {
  test(kind + ' records each employee choice once and updates the publisher totals @desktop', async ({ world }) => {
    const { page: employee } = await world.login('customer');
    const admin = await world.admin();
    const survey = kind === 'SURVEY';
    const title = survey ? 'Choose a campus workshop' : 'Weekend library hours';
    await draft(admin, title, kind);
    await field(admin, 'Question 1').fill('Which day works for you?');
    await admin.getByLabel(/^Choices for question 1/).fill('Saturday\nSunday');
    if (survey) {
      await click(admin, 'Add question');
      await field(admin, 'Question 2').fill('Which venue would you prefer?');
      await admin.getByLabel(/^Choices for question 2/).fill('Library\nCourtyard');
    }
    const id = await publish(admin, title, kind);
    await community(employee);
    await click(employee, (survey ? 'Take survey · ' : 'Open poll · ') + title);
    await employee.getByRole('radio', { name: 'Sunday' }).click();
    if (survey) {
      await click(employee, 'Next question');
      await employee.getByRole('radio', { name: 'Library' }).click();
    }
    const submit = survey ? 'Submit response' : 'Submit vote';
    const vote = await receipt(employee, 'customer', 'submitSurveyResponse', submit, id);
    expect(vote.version).toBe(1);
    await visible(employee, survey ? 'Response recorded' : 'Vote recorded');
    await expect(button(employee, submit)).toHaveCount(0);
    await select(admin, 'Workspace').selectOption({ label: 'Site administration' });
    await select(admin, 'Workspace').selectOption({ label: 'Campus communications' });
    await admin.getByText('Open another publication', { exact: true }).click();
    await field(admin, 'Publication reference').fill(id);
    await click(admin, 'Open preview');
    await visible(admin, 'Responses · 1');
    await visible(admin, 'Saturday · 0');
    await visible(admin, 'Sunday · 1');
    if (survey) {
      await visible(admin, 'Library · 1');
      await visible(admin, 'Courtyard · 0');
    }
  });
}

test('Organiser event reference and approved photos reach the employee gallery @desktop', async ({ world }) => {
  const { page: employee } = await world.login('customer');
  const { page: organiser } = await world.login('partner');
  await click(organiser, 'Event organiser');
  const event = select(organiser, 'Event');
  const selected = await event.selectOption({ label: 'Courtyard Sessions' });
  const admin = await world.admin();
  const title = 'Courtyard sessions in pictures';
  await draft(admin, title, 'GALLERY');
  await field(admin, 'Event reference').fill(selected[0]);
  await field(admin, 'Approved image 1').fill('pilot-event');
  await field(admin, 'Alternative text for image 1').fill('An outdoor gathering in the courtyard');
  await click(admin, 'Add image');
  await field(admin, 'Approved image 2').fill('pilot-campus');
  await field(admin, 'Alternative text for image 2').fill('A tree-lined path between the campus buildings');
  await publish(admin, title, 'GALLERY');
  await community(employee);
  await click(employee, 'Read more · ' + title);
  await visible(employee, 'Photo 1 of 2');
  await visible(employee, 'An outdoor gathering in the courtyard');
  await click(employee, /^View photo 2,/);
  await visible(employee, 'Photo 2 of 2');
  await visible(employee, 'A tree-lined path between the campus buildings');
  await visible(employee, 'Event ratings are available to attendees after admission.');
});
