import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { operations, type Authority } from '@rmz/contracts';
import type { Page, Response } from 'playwright';
import { prepare } from '../../../packages/api-clients/src/wire.ts';
import { staffResult, staffRoster } from '../staff/contracts.ts';
import { withMemberBrowser } from './members-fixture.ts';

const station = 'pilot-guard-gate-a';
const click = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).click();
const response = (page: Page, url: string, method: 'GET' | 'POST') =>
  page.waitForResponse(r => r.url() === url && r.request().method() === method);

// Freeze the credentials the host just accepted. A browser clearing its cookie
// or hiding a control must not be enough for the revocation check to pass.
async function guardRequests(origin: string, receipt: Response, actor: Authority, id: string, version: number) {
  const headers = await receipt.request().allHeaders();
  assert(headers.cookie && headers['x-csrf-token'] && headers['x-rmz-session-id'] === actor.sessionId &&
    headers['x-rmz-grant-id'] === actor.grantId && headers.origin === origin);
  const binding = {
    origin, cookie: headers.cookie, 'x-csrf-token': headers['x-csrf-token'],
    'x-rmz-session-id': actor.sessionId, 'x-rmz-grant-id': actor.grantId,
  };
  const { tenant, campus } = actor;
  const send = (wire: ReturnType<typeof prepare>) => fetch(origin + '/_pilot/security' + wire.path, {
    method: wire.body ? 'POST' : 'GET', headers: { ...wire.headers, ...binding }, body: wire.body,
    redirect: 'error', signal: AbortSignal.timeout(15_000),
  });
  return {
    read: () => send(prepare(operations.getIncident, { id }, tenant, campus, randomUUID())),
    arrive: () => send(prepare(operations.recordIncidentResponse,
      { id, expectedVersion: version, response: { action: 'ARRIVE' } }, tenant, campus, randomUUID(), randomUUID())),
  };
}

test('A named guard acknowledges an employee SOS, then loses duty access while both employees keep Customer',
  { timeout: 300_000 }, async () => {
    await withMemberBrowser({ port: 38203, slugs: ['admin', 'customer', 'security'] },
      async ({ origin, open, admin, employee, context, requestCode, fillSecret, freshMfa }) => {
        const site = await admin();
        const issuer = await context(site, 'admin');
        assert(issuer.mfaVerified && issuer.staffEnabled);
        const address = 'synthetic-guard@headrun.com';
        const personal = await employee(site, address);
        const member = await context(personal, 'customer');
        const identity = member.authorities.find(a => a.permissions.includes(operations.getIdentitySession.permission));
        assert(identity && member.member);
        const reporter = await employee(site, 'synthetic-reporter@headrun.com');
        const customer = await context(reporter, 'customer');
        const owner = customer.authorities.find(a => a.permissions.includes(operations.createIncident.permission));
        assert(customer.member && owner && owner.principal !== identity.principal);

        const roster = origin + '/_auth/admin/staff';
        async function confirm(action: 'ASSIGN' | 'REVOKE', onCommit?: () => Promise<void>) {
          await freshMfa(site.getByLabel('Fresh authenticator code'));
          const [change, refreshed] = await Promise.all([
            response(site, roster, 'POST').then(async r => {
              assert.equal(r.status(), 200, action + ' duty');
              const result = staffResult.safeParse(await r.json());
              assert(result.success && result.data.slotId === station && result.data.action === action);
              // Probe the writer as soon as the admin receives the commit,
              // before waiting for either browser to notice the new roster.
              await onCommit?.();
              return result.data;
            }),
            response(site, roster, 'GET'),
            click(site, action === 'ASSIGN' ? 'Confirm assignment' : 'Confirm revocation'),
          ]);
          assert.equal(refreshed.status(), 200);
          const directory = staffRoster.safeParse(await refreshed.json());
          assert(directory.success);
          const slot = directory.data.slots.find(s => s.slotId === station);
          assert(slot && slot.revision === change.revision && slot.lastOperationId === change.operationId);
          await site.getByText(action === 'ASSIGN' ? 'Duty assigned.' : 'Duty revoked.').waitFor();
          return slot;
        }

        await site.bringToFront();
        await click(site, 'Open duty roster');
        await site.getByLabel('Duty station').selectOption(station);
        await site.getByLabel('Verified employee').selectOption({ label: member.member.displayName });
        const start = await site.getByLabel('Start (IST)').inputValue();
        const end = await site.getByLabel('End (IST)').inputValue();
        await click(site, 'Review assignment');
        const assigned = await confirm('ASSIGN');
        const shift = assigned.assignment;
        assert(shift && shift.employmentId === identity.resource);
        assert.equal(Date.parse(shift.startsAt), Date.parse(start + '+05:30'));
        assert.equal(Date.parse(shift.endsAt), Date.parse(end + '+05:30'));
        assert(Date.parse(shift.startsAt) <= Date.now() && Date.now() < Date.parse(shift.endsAt));

        const guard = await open('security');
        await fillSecret(guard.getByLabel('Email code'), await requestCode(guard, 'security', address));
        const [verified] = await Promise.all([
          response(guard, origin + '/_auth/security/verify', 'POST'), click(guard, 'Verify and sign in'),
        ]);
        assert.equal(verified.status(), 200);
        await click(guard, 'Sign in for shift');
        await guard.getByText('No active calls for this shift.', { exact: true }).waitFor();
        const duty = await context(guard, 'security');
        assert.equal(new Set([issuer.sessionId, member.sessionId, customer.sessionId, duty.sessionId]).size, 4);
        const [actor] = duty.authorities;
        assert(duty.authorities.length === 1 && actor.role === 'guard' && actor.resource === 'gate-a' &&
          actor.principal === identity.principal && actor.shiftId && actor.grantVersion === assigned.revision);

        await reporter.bringToFront();
        const { createIncident, acceptIncident, getIncident } = operations;
        const [submitted] = await Promise.all([
          response(reporter, origin + '/_pilot/customer' + createIncident.path, createIncident.method),
          click(reporter, 'Send test SOS'),
        ]);
        assert.equal(submitted.status(), 200);
        const opened = createIncident.output.safeParse(await submitted.json());
        assert(opened.success && opened.data.state === 'OPEN');
        const panel = reporter.getByRole('dialog', { name: 'Test SOS', exact: true });
        await panel.getByText('Waiting for acknowledgement').waitFor();
        const { incidentId } = opened.data;
        await guard.bringToFront();
        await guard.getByText('Incident ' + incidentId, { exact: true }).waitFor();
        const accept = origin + '/_pilot/security' + acceptIncident.path.replace('{id}', encodeURIComponent(incidentId));
        const [receipt] = await Promise.all([
          response(guard, accept, acceptIncident.method), click(guard, 'Accept SOS'),
        ]);
        assert.equal(receipt.status(), 200);
        const accepted = acceptIncident.output.safeParse(await receipt.json());
        assert(accepted.success && accepted.data.incidentId === incidentId && accepted.data.state === 'ACKNOWLEDGED' &&
          accepted.data.version > opened.data.version);
        await guard.getByRole('button', { name: 'Mark arrival', exact: true }).waitFor();
        await reporter.bringToFront();
        await panel.getByText('Acknowledged', { exact: true }).waitFor();
        const requests = await guardRequests(origin, receipt, actor, incidentId, accepted.data.version);
        const before = await requests.read();
        assert.equal(before.status, 200);
        const previous = getIncident.output.safeParse(await before.json());
        assert(previous.success && previous.data.incidentId === incidentId && previous.data.version === accepted.data.version);

        await site.bringToFront();
        await click(site, 'Revoke duty');
        const revoked = await confirm('REVOKE', async () => {
          const denied = await Promise.all([requests.read(), requests.arrive()]);
          assert.deepEqual(denied.map(r => r.status), [401, 401]);
          for (const result of denied) assert(!(await result.text()).includes(incidentId));
        });
        assert(!revoked.assignment && revoked.revision === assigned.revision + 1 && Date.now() < Date.parse(shift.endsAt));
        await guard.bringToFront();
        await guard.getByLabel('Work email').waitFor({ timeout: 40_000 });
        assert.equal(await guard.getByText('Incident ' + incidentId, { exact: true }).count(), 0);
        assert.equal((await guard.request.get(origin + '/_pilot/security/context', { maxRedirects: 0 })).status(), 401);

        // The rejected arrival cannot advance the incident, or remove either
        // the reporter's access or the former guard's separate employee login.
        const detail = origin + '/_pilot/customer' + getIncident.path.replace('{id}', encodeURIComponent(incidentId));
        const current = await reporter.request.get(detail, { headers: {
          'x-rmz-session-id': customer.sessionId, 'x-rmz-grant-id': owner.grantId,
          'x-tenant-id': owner.tenant, 'x-campus-id': owner.campus, 'x-correlation-id': randomUUID(),
        }, maxRedirects: 0 }).catch(() => { throw new Error('Could not retrieve the employee incident'); });
        assert.equal(current.status(), 200);
        const view = getIncident.output.safeParse(await current.json());
        assert(view.success && view.data.incidentId === incidentId && view.data.state === 'ACKNOWLEDGED' &&
          view.data.version === accepted.data.version && view.data.history.every(item => !item.dutyId));
        assert.deepEqual(view.data.history.map(item => item.event), ['OPENED', 'ACCEPTED']);
        assert((await context(personal, 'customer')).sessionId === member.sessionId);
      });
  });
