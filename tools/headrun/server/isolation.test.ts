import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { operations } from '@rmz/contracts';
import { withPilotCluster } from '../database/fixture.ts';
import { pilotPools } from '../database/index.ts';
import { duty, isolationFixture } from './isolation-fixture.ts';

const scopes = [
  { tenant: 'headrun', campus: 'headrun-pilot' },
  { tenant: 'second-tenant', campus: 'headrun-pilot' },
  { tenant: 'headrun', campus: 'second-campus' },
];
const forbidden = { code: 'FORBIDDEN' };
const missing = { code: 'NOT_FOUND' };

test('3A · PRD-02/42/30 · first administrators, campus policy and revoking one Security duty during test SOS',
  { timeout: 120_000 }, async () => {
    await withPilotCluster(async db => {
      const connect = await isolationFixture(scopes);
      const { manage, register, assign, employeeLogin, incident, current, events } = connect(db.pool);
      const members = [];
      for (const scope of scopes) {
        const { site, admin, registration } = await register(scope);
        await assert.rejects(manage(admin, 'assignOperatorDuty', duty), forbidden);
        const guard = await assign(site);
        const { employee, importId } = await employeeLogin(admin);
        assert.equal((await current(employee))?.level, 1);
        assert.deepEqual(await manage(employee, 'listRecentGuests', {}), { guests: [] });
        members.push({ site, admin, employee, importId, guard, registration });
      }

      const [headrun, second, branch] = members;
      assert.equal(new Set(members.map(row => row.registration.appointmentId)).size, scopes.length);
      assert.equal(new Set(members.map(row => row.employee.principal)).size, scopes.length);
      assert.equal(new Set(members.map(row => row.guard.principal)).size, 1);
      assert.equal(new Set(members.map(row => row.guard.shiftId)).size, scopes.length);
      for (const foreign of [second, branch]) {
        await assert.rejects(manage(headrun.admin, 'getEmployeeImport', { id: foreign.importId }), forbidden);
        await assert.rejects(manage(headrun.admin, 'importEmployees',
          { batchRef: 'cross-scope', source: { kind: 'CODES', count: 1 } }, foreign.admin), forbidden);
        assert.equal(await current({ ...headrun.admin, tenant: foreign.admin.tenant, campus: foreign.admin.campus }), null);
      }

      // Change a non-emergency permission while all three level-one sessions are active.
      const rules = [{ targetRole: 'employee' as const, permission: operations.listRecentGuests.permission,
        minimumLevel: 2 as const }];
      await manage(branch.admin, 'configureCampusAccess',
        { id: branch.admin.tenant, expectedVersion: branch.registration.version, rules });
      await assert.rejects(manage(branch.employee, 'listRecentGuests', {}), forbidden);
      for (const member of [headrun, second]) {
        assert.deepEqual(await manage(member.employee, 'listRecentGuests', {}), { guests: [] });
      }

      // The same command and signal IDs must resolve separately in all three partitions.
      const key = randomUUID();
      const signal = { signalId: randomUUID() };
      const calls = await Promise.all(members.map(async member => {
        const opened = await incident(member.employee, 'createIncident', signal, key);
        assert.equal(opened.state, 'OPEN');
        assert.equal(opened.escalationLevel, 0);
        return { ...member, opened, accept: { id: opened.incidentId, expectedVersion: opened.version } };
      }));
      assert.equal(new Set(calls.map(call => call.opened.incidentId)).size, scopes.length);
      for (const call of calls) {
        const { employee, guard, opened, accept } = call;
        for (const other of calls.filter(row => row !== call)) {
          await assert.rejects(incident(other.employee, 'getIncident', { id: accept.id }), missing);
          await assert.rejects(incident(other.guard, 'acceptIncident', accept), missing);
        }
        await assert.rejects(incident(employee, 'acceptIncident', accept), forbidden);
        assert.deepEqual((await incident(guard, 'listIncidentAlerts', {})).alerts, [opened]);
        const status = await incident(employee, 'getAccessOperationStatus', { id: key });
        assert.equal(status.resultId, opened.incidentId);
        assert.equal(status.status, 'COMMITTED');
        assert.deepEqual(await events(employee, 'access-and-safety'), [{
          tenant_id: employee.tenant, campus_id: employee.campus, event_type: 'incident.created',
          payload: { incidentId: opened.incidentId },
        }]);
      }

      const [first] = calls;
      const receipt = randomUUID();
      const acknowledged = await incident(first.guard, 'acceptIncident', first.accept, receipt);
      assert.equal(acknowledged.state, 'ACKNOWLEDGED');
      assert.equal(acknowledged.incidentId, first.opened.incidentId);
      const revoke = { id: first.guard.grantId, expectedVersion: first.guard.grantVersion };
      for (const denied of [first.admin, second.site, branch.site]) {
        await assert.rejects(manage(denied, 'revokeGrant', revoke), forbidden);
      }
      const result = await manage(first.site, 'revokeGrant', revoke);
      assert.equal(result.localAccess, 'DENIED');
      assert.equal(result.legacyDenial, 'PENDING');
      assert.equal(await current(first.guard), null);
      await assert.rejects(incident(first.guard, 'listIncidentAlerts', {}), forbidden);
      await assert.rejects(incident(first.guard, 'recordIncidentResponse', { id: first.accept.id,
        expectedVersion: acknowledged.version, response: { action: 'ARRIVE' } }), forbidden);
      assert.deepEqual(await events(first.site, 'identity-and-tenancy'), [{
        tenant_id: first.site.tenant, campus_id: first.site.campus, event_type: 'identity.grant.revoked',
        payload: { grantId: first.guard.grantId, principalId: first.guard.principal },
      }]);

      // Reopen both writers with the same stale grants and no revocation event delivery.
      await db.close();
      const fresh = pilotPools(db.config);
      try {
        const reopened = connect(fresh.pool);
        await assert.rejects(reopened.incident(first.guard, 'acceptIncident', first.accept, receipt), forbidden);
        await assert.rejects(reopened.manage(branch.employee, 'listRecentGuests', {}), forbidden);
        for (const call of calls) {
          const { guard, employee, accept, opened } = call;
          const expected = call === first ? acknowledged : await reopened.incident(guard, 'acceptIncident', accept);
          assert.equal(expected.incidentId, opened.incidentId);
          assert.equal(expected.state, 'ACKNOWLEDGED');
          const detail = await reopened.incident(employee, 'getIncident', { id: accept.id });
          assert.equal(detail.incidentId, opened.incidentId);
          assert.equal(detail.state, 'ACKNOWLEDGED');
          assert.equal(detail.version, expected.version);
          assert.deepEqual(detail.history.map(row => row.event), ['OPENED', 'ACCEPTED']);
          assert(detail.history.every(row => !row.dutyId));
        }
      } finally { await fresh.close(); }
    });
  });
