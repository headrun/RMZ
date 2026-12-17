import assert from 'node:assert/strict';
import { test } from 'node:test';
import { operations, type Authority } from '@rmz/contracts';
import type { Page } from 'playwright';
import type { PilotContext } from '../client/context.ts';
import { withMemberBrowser } from './members-fixture.ts';

function employment(ctx: PilotContext) {
  const actor = ctx.authorities.find(a => a.permissions.includes(operations.getIdentitySession.permission));
  assert(actor && ctx.member && !ctx.mfaVerified && actor.role === 'employee');
  assert(actor.principal !== 'pilot-employee' && actor.resource !== 'employment-headrun');
  assert(ctx.authorities.every(a => a.role === 'employee' && a.principal === actor.principal &&
    a.tenant === 'headrun' && a.campus === 'headrun-pilot' && !a.shiftId));
  return { actor, label: ctx.member.displayName };
}

function read(page: Page, actor: Authority, path: string) {
  return page.request.get(new URL('/_pilot/customer' + path, page.url()).href, {
    headers: {
      'x-tenant-id': actor.tenant, 'x-campus-id': actor.campus,
      'x-rmz-session-id': actor.sessionId, 'x-rmz-grant-id': actor.grantId,
    }, maxRedirects: 0,
  }).catch(() => { throw new Error('Could not read Customer record'); });
}

test('Site approval requires a fresh email sign-in and isolates each employee’s records and test SOS',
  { timeout: 180_000 }, async () => {
    await withMemberBrowser({ port: 38202, slugs: ['customer', 'admin'] },
      async ({ origin, admin, employee, context, db }) => {
        const reviewer = await admin();
        const reporter = await employee(reviewer);
        const member = employment(await context(reporter, 'customer'));
        const other = await employee(reviewer, 'second-employee@headrun.com');
        const peer = employment(await context(other, 'customer'));
        assert(reporter.context() !== reviewer.context() && other.context() !== reporter.context());
        assert(member.actor.principal !== peer.actor.principal && member.actor.resource !== peer.actor.resource);
        for (const slug of ['admin', 'tenant', 'security']) {
          assert.equal((await reporter.request.get(origin + '/_pilot/' + slug + '/context')).status(), 401);
        }
        const { getIdentitySession, createIncident, getIncident, listIncidentAlerts } = operations;
        const identity = await read(reporter, member.actor, getIdentitySession.path);
        assert.equal(identity.status(), 200);
        const own = getIdentitySession.output.safeParse(await identity.json());
        assert(own.success && own.data.uid === member.actor.principal && own.data.sessionId === member.actor.sessionId &&
          own.data.grants.some(g => g.level === 1 && g.grantId === member.actor.grantId && g.resourceId === member.actor.resource));
        await reporter.bringToFront();
        await reporter.getByRole('tab', { name: 'Me', exact: true }).click();
        await reporter.getByText(member.label, { exact: true }).waitFor();
        assert.equal(await reporter.getByText(peer.label, { exact: true }).count(), 0);
        await reporter.getByRole('tab', { name: 'Today', exact: true }).click();
        const [submitted] = await Promise.all([
          reporter.waitForResponse(r => r.request().method() === createIncident.method &&
            r.url() === origin + '/_pilot/customer' + createIncident.path),
          reporter.getByRole('button', { name: 'Send test SOS', exact: true }).click(),
        ]);
        assert.equal(submitted.status(), 200);
        const opened = createIncident.output.safeParse(await submitted.json());
        assert(opened.success && opened.data.state === 'OPEN');
        const { incidentId } = opened.data;
        const panel = reporter.getByRole('dialog', { name: 'Test SOS', exact: true });
        await panel.getByText('Test only · No emergency response').waitFor();
        await panel.getByText('Waiting for acknowledgement').waitFor();
        const events = await db.inspect('access-and-safety').query(
          `SELECT envelope->'data' AS payload FROM outbox_events
            WHERE tenant_id='headrun' AND campus_id='headrun-pilot' AND event_type='incident.created'`);
        assert.deepEqual(events.rows, [{ payload: { incidentId } }]);

        const path = getIncident.path.replace('{id}', encodeURIComponent(incidentId));
        const incident = await read(reporter, member.actor, path);
        assert.equal(incident.status(), 200);
        const detail = getIncident.output.safeParse(await incident.json());
        assert(detail.success && detail.data.incidentId === incidentId && detail.data.history[0]?.event === 'OPENED');
        const denied = await read(other, peer.actor, path);
        assert.equal(denied.status(), 403);
        assert(!(await denied.text()).includes(incidentId), 'Another employee received a private incident reference');
        const inbox = await read(other, peer.actor, listIncidentAlerts.path);
        assert.equal(inbox.status(), 200);
        const alerts = listIncidentAlerts.output.safeParse(await inbox.json());
        assert(alerts.success && alerts.data.alerts.length === 0);

        await other.bringToFront();
        await other.getByRole('tab', { name: 'Me', exact: true }).click();
        await other.getByText(peer.label, { exact: true }).waitFor();
        await other.getByRole('button', { name: 'Sign out', exact: true }).click();
        await other.getByLabel('Work email').waitFor();
        assert.equal((await read(other, peer.actor, getIdentitySession.path)).status(), 401);
        assert.equal((await read(reporter, member.actor, path)).status(), 200);
      });
  });

test('Site administrator appoints a separate MFA tenant administrator who can end an active employment',
  { timeout: 180_000 }, async () => {
    await withMemberBrowser({ port: 38204, slugs: ['customer', 'admin', 'tenant'] },
      async ({ origin, admin, employee, tenant, context }) => {
        const site = await admin();
        const { registration } = await context(site, 'admin');
        assert(registration);
        await site.getByText(registration.registrationRef, { exact: true }).waitFor();
        await site.getByText(registration.firstAdminRef, { exact: true }).waitFor();
        await site.getByRole('button', { name: 'Review appointment', exact: true }).click();
        const { registerTenant, offboardEmployee } = operations;
        const [appointed] = await Promise.all([
          site.waitForResponse(origin + '/_pilot/admin' + registerTenant.path),
          site.getByRole('button', { name: 'Confirm appointment', exact: true }).click(),
        ]);
        assert.equal(appointed.status(), 200);
        const receipt = registerTenant.output.safeParse(await appointed.json());
        assert(receipt.success && receipt.data.tenantId === 'headrun' && receipt.data.campusId === 'headrun-pilot');
        await site.getByText('Appointment ' + receipt.data.appointmentId + ' · The administrator must sign in separately with MFA.').waitFor();
        const customer = await employee(site);
        const { actor, label } = employment(await context(customer, 'customer'));
        const manager = await tenant();
        const access = await context(manager, 'tenant');
        assert(manager.context() !== site.context() && manager.context() !== customer.context());
        assert(access.mfaVerified && access.authorities.every(a => a.role === 'tenant-admin' &&
          a.principal !== 'pilot-administrator' && a.principal !== actor.principal));
        assert(access.tenantAssignment?.assignment.people.some(person =>
          person.id === actor.resource && person.principal === actor.principal && person.label === label));
        for (const slug of ['admin', 'customer']) {
          assert.equal((await manager.request.get(origin + '/_pilot/' + slug + '/context')).status(), 401);
        }
        await manager.getByRole('link', { name: 'Departures', exact: true }).click();
        await manager.getByRole('checkbox', { name: label + ' · ' + actor.resource, exact: true }).check();
        await manager.getByRole('button', { name: 'Review departures (1)', exact: true }).click();
        const [offboarded] = await Promise.all([
          manager.waitForResponse(origin + '/_pilot/tenant' + offboardEmployee.path.replace('{id}', actor.resource)),
          manager.getByRole('button', { name: 'Confirm 1 departure', exact: true }).click(),
        ]);
        assert.equal(offboarded.status(), 200);
        const departure = offboardEmployee.output.safeParse(await offboarded.json());
        assert(departure.success && departure.data.localAccess === 'DENIED');
        await manager.getByText('Local access', { exact: true }).waitFor();
        await manager.getByText('Denied', { exact: true }).waitFor();
        assert.equal((await read(customer, actor, operations.getIdentitySession.path)).status(), 401);
        assert.equal((await customer.request.get(origin + '/_pilot/customer/context')).status(), 401);
        await customer.reload();
        await customer.getByLabel('Work email').waitFor();
        assert.equal(await customer.getByRole('button', { name: 'Send test SOS' }).count(), 0);
        assert((await context(manager, 'tenant')).mfaVerified && (await context(site, 'admin')).mfaVerified);
      });
  });
