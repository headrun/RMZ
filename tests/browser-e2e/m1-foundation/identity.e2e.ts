import type { Page } from 'playwright/test';
import { operations } from '@rmz/contracts';
import { expect, fillSecret, test, type MultiActorWorld } from '../world.ts';
import { appoint, button, click, submit } from './actors.ts';

test.use({ members: true });

async function verifyLevel(world: MultiActorWorld, page: Page, slug: 'tenant' | 'admin' | 'customer', level: number) {
  const ctx = await world.context(page, slug);
  const op = operations.getIdentitySession;
  const actor = ctx.authorities.find(a => a.permissions.includes(op.permission))!;
  const identity = await page.request.get(new URL('/_pilot/' + slug + op.path, page.url()).href, {
    headers: { 'x-tenant-id': actor.tenant, 'x-campus-id': actor.campus,
      'x-rmz-session-id': actor.sessionId, 'x-rmz-grant-id': actor.grantId },
  });
  expect(identity.status()).toBe(200);
  const session = op.output.parse(await identity.json());
  expect(session.uid).toBe(actor.principal);
  expect(session.grants).toContainEqual(expect.objectContaining({
    grantId: actor.grantId, resourceId: actor.resource, role: actor.role, level,
  }));
  return actor;
}

test('PRD-01/02/03 · MFA appointment, three verification levels, private one-use employee code and replay @desktop',
  async ({ world }) => {
    const { page: evaluator } = await world.login('customer');
    const admin = await world.admin();
    const { page: employer } = await appoint(world, admin);
    const site = await verifyLevel(world, admin, 'admin', 3);
    const manager = await verifyLevel(world, employer, 'tenant', 3);
    expect(site.principal).not.toBe(manager.principal);
    const pilot = await verifyLevel(world, evaluator, 'customer', 2);

    await click(employer, 'Login codes');
    await expect(employer.getByLabel('Work email')).toHaveCount(0);
    await expect(employer.getByLabel('Number of login codes')).toHaveValue('1');
    const batch = await submit(employer, 'Review codes', 'importEmployees');
    expect(batch).toMatchObject({ ready: 1, issues: 0, state: 'REVIEW' });
    const receipt = await submit(employer, 'Confirm 1 code slot', 'confirmEmployeeImport', batch.importId);
    expect(receipt).toMatchObject({ codesAvailable: 1, invitationsQueued: 0, state: 'COMMITTED' });
    await expect(employer.getByText('1 active employee', { exact: true })).toBeVisible();
    await click(employer, 'Start another batch');
    const assignment = (await world.context(employer, 'tenant')).tenantAssignment!.assignment;
    expect(assignment.people).toHaveLength(1);
    const [recipient] = assignment.people;
    expect(recipient.codeEligible).toBe(true);
    await employer.getByLabel('Code recipient').selectOption(recipient.id);
    await click(employer, 'Issue employee code');
    await world.freshTenantMfa(employer.getByLabel('Fresh authenticator code'));
    await click(employer, 'Generate one-use code');
    await click(employer, 'Reveal once');
    const display = employer.getByRole('dialog').locator('code');
    await expect(display).toBeVisible();
    const secret = await display.innerText();
    expect(/^[A-Za-z0-9_-]{43}$/.test(secret)).toBe(true);
    await click(employer, 'Hide and finish');
    await expect(display).toBeHidden();
    expect((await employer.locator('body').innerText()).includes(secret)).toBe(false);

    async function redeem(replay: boolean) {
      const page = await world.open('customer');
      await click(page, 'Use an employer code');
      await expect(page.getByLabel('Work email')).toBeHidden();
      await fillSecret(page.getByLabel('Employer code', { exact: true }), secret);
      const endpoint = '/_auth/customer/employer-code';
      if (replay) world.expectHTTP(page, 401, /^\/_auth\/customer\/employer-code$/);
      const [response] = await Promise.all([page.waitForResponse(r => r.url().endsWith(endpoint)), click(page, 'Continue')]);
      expect(response.status()).toBe(replay ? 401 : 200);
      return page;
    }
    const employee = await redeem(false);
    await submit(employee, 'Show pass', 'issueCampusCredential');
    await expect(employee.getByTestId('campus-pass-qr')).toBeVisible();
    const actor = await verifyLevel(world, employee, 'customer', 1);
    expect(actor).toMatchObject({ principal: recipient.principal, resource: recipient.id, role: 'employee' });
    expect(actor.principal).not.toBe(pilot.principal);
    const rejected = await redeem(true);
    await expect(rejected.getByText(/couldn’t verify this employer code/)).toBeVisible();
    await expect(button(rejected, 'Show pass')).toHaveCount(0);
    expect((await world.context(employee, 'customer')).sessionId).toBe(actor.sessionId);
  });

test('PRD-01/03/42 · A real OTP and password without the correct MFA cannot open Site Administration @desktop',
  async ({ world }) => {
    const { page: evaluator } = await world.login('customer');
    const admin = await world.admin();
    const named = await world.employee(admin, 'synthetic-company@headrun.com');
    const account = await verifyLevel(world, named, 'customer', 1);
    await named.getByRole('tab', { name: 'Me', exact: true }).click();
    await expect(named.getByText('Employee ' + account.resource.slice(0, 8).toUpperCase(), { exact: true })).toBeVisible();
    expect((await admin.locator('body').innerText()).includes('synthetic-company@headrun.com')).toBe(false);

    const impostor = await world.open('admin');
    const code = await world.requestCode(impostor, 'admin', 'invited@example.invalid');
    await fillSecret(impostor.getByLabel('Email code'), code);
    await world.fillPortalPassword(impostor, 'admin');
    await click(impostor, 'Verify and sign in');
    await expect(impostor.getByLabel('Authenticator code')).toBeFocused();
    const factor = impostor.getByLabel('Authenticator code');
    await world.freshMfa(factor);
    const valid = await factor.inputValue();
    await fillSecret(factor, (valid[0] === '1' ? '2' : '1') + valid.slice(1));
    world.expectHTTP(impostor, 401, /^\/_auth\/admin\/verify$/);
    await click(impostor, 'Verify and sign in');
    await expect(impostor.getByText(/Check your password and both codes/)).toBeVisible();
    expect((await impostor.request.get(new URL('/_pilot/admin/context', impostor.url()).href)).status()).toBe(401);
    await expect(button(impostor, 'Open duty roster')).toHaveCount(0);
    await expect(impostor.getByLabel('Portal password')).toHaveValue('');
    await expect(factor).toHaveValue('');
    await expect(impostor.getByLabel('Email code')).toHaveValue('');
    await submit(evaluator, 'Show pass', 'issueCampusCredential');
    expect((await world.context(admin, 'admin')).mfaVerified).toBe(true);
  });
