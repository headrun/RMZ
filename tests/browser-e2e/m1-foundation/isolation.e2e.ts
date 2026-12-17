import { randomUUID } from 'node:crypto';
import { operations, type Authority } from '@rmz/contracts';
import type { Page } from 'playwright/test';
import { prepare } from '../../../packages/api-clients/src/wire.ts';
import { expect, test, type MultiActorWorld } from '../world.ts';
import { appoint, click, submit } from './actors.ts';

test.use({ members: true });

// Use a new tab in the *same* signed-in profile. A browser deep link does
// not have an SDK to supply the selected grant and scope automatically.
async function boundaries(world: MultiActorWorld, page: Page, portal: 'tenant' | 'customer',
  actor: Authority, rater: Authority, own: string) {
  const tab = await page.context().newPage();
  const base = new URL(page.url()).origin + '/_pilot/' + portal;
  const headers = { 'x-rmz-session-id': actor.sessionId, 'x-rmz-grant-id': actor.grantId };
  const navigate = async (id: string, scope: Pick<Authority, 'tenant' | 'campus'>, expected: 200 | 403 | 404) => {
    const wire = prepare(operations.getServiceRequest, { id }, scope.tenant, scope.campus, randomUUID());
    await tab.setExtraHTTPHeaders({ ...wire.headers, ...headers });
    if (expected !== 200) world.expectHTTP(tab, expected, new RegExp('^/_pilot/' + portal + wire.path + '$'));
    const response = await tab.goto(base + wire.path);
    expect(response?.status()).toBe(expected);
    if (expected === 200) {
      expect(operations.getServiceRequest.output.parse(await response!.json()).id).toBe(own);
    } else {
      expect((await tab.locator('body').innerText()).includes(id)).toBe(false);
    }
  };
  await navigate(own, actor, 200);
  // A real Tower B object is absent inside the Tower A resource partition.
  await navigate(world.scopes.alpha.requestId, actor, 404);
  const binding = await page.request.get(base + '/context', { headers });
  expect(binding.status()).toBe(200);
  const csrf = binding.headers()['x-csrf-token'];
  expect(Boolean(csrf)).toBe(true);
  expect(rater.permissions).toContain(operations.submitRating.permission);
  for (const other of [world.scopes.beta, world.scopes.remote]) {
    await navigate(other.requestId, other, 403);
    // A valid grant and CSRF binding must not allow creating an item in the
    // other partition. This supplementary refusal probe makes no setup writes.
    const create = prepare(operations.createServiceRequest, {
      requestRef: randomUUID(), locationId: 'lobby', title: 'Scope rejection', details: 'Must not be stored',
    }, other.tenant, other.campus, randomUUID(), randomUUID());
    const rating = prepare(operations.submitRating, {
      kind: 'SERVICE', evidenceId: other.requestId, score: 3,
    }, other.tenant, other.campus, randomUUID(), randomUUID());
    for (const [wire, grant] of [[create, actor], [rating, rater]] as const) {
      const denied = await page.request.post(base + wire.path, {
        data: wire.body, headers: { ...wire.headers, ...headers, 'x-rmz-grant-id': grant.grantId,
          origin: new URL(page.url()).origin, 'x-csrf-token': csrf },
        maxRedirects: 0,
      });
      expect(denied.status()).toBe(403);
      expect((await denied.json()).code).toBe('FORBIDDEN');
    }
    await expect(page.locator('body')).not.toContainText(other.title);
  }
  await navigate(own, actor, 200);
  await tab.close();
}

test('PRD-02/42 · Tenant Alpha employee and administrator cannot see or write Beta or a second campus @desktop',
  async ({ world }) => {
    const site = await world.admin();
    const employee = await world.employee(site, 'synthetic-alpha@headrun.com');
    const personal = await world.context(employee, 'customer');
    const { page: tenant, ctx: employer } = await appoint(world, site);
    const person = personal.authorities.find(a => a.resource === 'tower-a')!;
    const manager = employer.authorities.find(a => a.resource === 'tower-a')!;
    expect(person.tenant).toBe(world.scopes.alpha.tenant);
    expect(manager.campus).toBe(world.scopes.alpha.campus);
    expect(employer.tenantAssignment?.assignment.people.map(p => p.principal)).toContain(person.principal);
    await tenant.getByRole('link', { name: 'Company settings', exact: true }).click();
    await tenant.getByLabel('Subject', { exact: true }).first().fill('Alpha office light');
    await tenant.getByLabel('What needs fixing?', { exact: true }).fill('Replace a faulty bulb');
    const company = await submit(tenant, 'Send repair request', 'createServiceRequest');
    const office = await submit(tenant, 'View my repairs', 'listServiceRequests');
    expect(office.requests.map(item => item.id)).toEqual([company.id]);
    await expect(tenant.getByText('Alpha office light', { exact: true })).toBeVisible();

    await employee.bringToFront();
    await employee.getByRole('tab', { name: 'Campus', exact: true }).click();
    await click(employee, 'Help & support');
    await click(employee, /^Repairs,/);
    await click(employee, 'Location, Choose a location');
    await click(employee, 'Choose location, Meeting room A');
    await employee.getByLabel('What needs fixing?', { exact: true }).fill('Alpha private repair');
    await employee.getByLabel('Details', { exact: true }).fill('Please check the fan');
    const personalRepair = await submit(employee, 'Submit repair request', 'createServiceRequest');
    await click(employee, 'View progress for ' + personalRepair.title);
    await expect(employee.getByText('Request ' + personalRepair.id.slice(-8))).toBeVisible();
    await expect(employee.getByText('Please check the fan', { exact: true })).toBeVisible();
    const list = operations.listServiceRequests;
    const [refreshed] = await Promise.all([
      tenant.waitForResponse(r => r.request().method() === list.method &&
        new URL(r.url()).pathname.endsWith(list.path)),
      click(tenant, 'Reload repairs'),
    ]);
    // The portal can retain the original list only on an exact ETag match.
    if (refreshed.status() === 304) {
      const tag = refreshed.request().headers()['if-none-match'];
      expect(tag).toBeTruthy();
      expect(refreshed.headers().etag).toBe(tag);
    } else {
      expect(refreshed.status()).toBe(200);
      const visible = list.output.parse(await refreshed.json());
      expect(visible.requests.map(item => item.id)).toEqual([company.id]);
    }
    await expect(tenant.getByRole('button', { name: 'Open repair ' + company.title })).toBeVisible();
    await expect(tenant.locator('body')).not.toContainText(personalRepair.title);
    const rater = personal.authorities.find(a => a.permissions.includes(operations.submitRating.permission))!;
    await boundaries(world, employee, 'customer', person, rater, personalRepair.id);
    await boundaries(world, tenant, 'tenant', manager, manager, company.id);

    const { page: lobby } = await world.login('front-office', { duty: 'Lobby manager' });
    await expect(lobby.getByRole('button', { name: 'View request ' + company.title, exact: true })).toBeVisible();
    await click(lobby, 'View request ' + personalRepair.title);
    await expect(lobby.getByText('Please check the fan', { exact: true })).toBeVisible();
    for (const scope of Object.values(world.scopes)) {
      await expect(lobby.locator('body')).not.toContainText(scope.title);
    }
    await click(lobby, 'Tower A technician');
    await click(lobby, 'High');
    const assigned = await submit(lobby, 'Assign repair', 'assignServiceRequest', personalRepair.id);
    expect(assigned.state).toBe('ASSIGNED');
    const { page: facilities } = await world.login('facilities');
    await click(facilities, 'Open ' + personalRepair.title + ', room-a, High priority, Assigned');
    await facilities.getByLabel('Progress notes', { exact: true }).fill('Checking the fan');
    const update = await submit(facilities, 'Save progress', 'updateRepairProgress', personalRepair.id);
    expect(update.state).toBe('IN_PROGRESS');
    await employee.bringToFront();
    await expect(employee.getByText('Checking the fan', { exact: true })).toBeVisible();
    await expect(tenant.locator('body')).not.toContainText('Checking the fan');
  });
