import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import type { Authority } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/access-and-safety';
import { domain as identityDomain } from '@rmz/contracts/identity-and-tenancy';
import { createService as createIdentity } from '../../identity-and-tenancy/src/index.ts';
import { createService } from '../src/index.ts';
import type { Key, Input, Output } from '../src/model.ts';

it('PRD-01,05,30 · an Identity employee session uses its separate employment resource for pass, entry and SOS', async () => {
  const site = { tenant: 'tenant', campus: 'campus' };
  const now = Date.parse('2026-12-16T09:00:00Z');
  const uid = 'subject-1';
  const employmentId = 'employment-52';
  const grants: Authority[] = [];
  const allowed = ['issueCampusCredential', 'listMyCampusEntries', 'createIncident', 'getIncident'] as const;
  let otp: string | undefined;
  const identity = createIdentity({
    accounts: [{ uid, grants: [{
      tenantId: site.tenant, campusId: site.campus, role: 'employee', level: 2,
      grantId: 'employee-grant', resourceId: employmentId,
      permissions: allowed.map(operation => domain.operations[operation].permission),
    }] }],
    clock: () => now,
    sendOtp: message => { otp = message.otp; },
    onSession: records => grants.push(...records.map(record => record.authority)),
  });
  const bootstrap = (operation: string, input: Record<string, unknown>) => identity.dispatch({
    ...site, domain: identityDomain.name, operation, input, correlationId: randomUUID(), operationId: randomUUID(),
  });
  const { challengeId } = identityDomain.operations.requestOtp.output.parse(
    await bootstrap('requestOtp', { target: { kind: 'ACCOUNT', uid } }));
  await bootstrap('verifySignIn', { proof: { kind: 'OTP', challengeId, otp } });
  const [issued] = grants;
  expect(issued).toMatchObject({ principal: uid, resource: employmentId, role: 'employee' });
  const record = await identity.writer(issued, new AbortController().signal);
  expect(record?.authority).toEqual(issued);
  const expiresAt = new Date(now + 30_000).toISOString();
  const subject = { ...site, kind: 'EMPLOYEE' as const, holder: uid, employmentId, entitlementId: 'ent-1', version: 1, expiresAt };
  const access = createService({
    now: () => now,
    sites: [{ ...site, readers: [{ readerId: 'gate', principal: 'reader', purpose: 'GATE', status: 'LIVE' }],
      teamId: 'team', duties: [], rounds: [], escalationMs: 15_000, locationMaxAgeMs: 60_000 }],
    active: (a, op) => a.role === 'access-reader' ? a.principal === 'reader' :
      identity.lookup(a)?.authority.permissions.includes(domain.name + '.' + op) === true,
    entitlement: () => subject,
    eligible: s => s.holder === uid && s.employmentId === employmentId,
    provision: () => ({ presentationRef: randomUUID(), credentialId: randomUUID(), expiresAt }),
    verifyScan: () => true,
    passage: () => ({ direction: 'IN', occurredAt: new Date(now).toISOString() }),
  });
  const call = <K extends Key>(actor: Authority, operation: K, input: Input<K>) => access.dispatch({
    ...site, domain: domain.name, operation, authority: actor, input, correlationId: randomUUID(), operationId: randomUUID(),
  }) as Promise<Output<K>>;
  const device = { ...site, principal: 'reader', resource: 'gate', role: 'access-reader', sessionId: 'reader-session',
    grantId: 'reader-grant', grantVersion: 1,
    permissions: [domain.operations.validateCampusPass.permission, domain.operations.confirmCampusPassage.permission] };
  const proof = await call(issued, 'issueCampusCredential', { medium: 'NFC', issuanceId: 'issuance' });
  const { validationId } = await call(device, 'validateCampusPass', {
    readerId: 'gate', scanId: 'scan', presentationRef: proof.presentationRef,
  });
  await call(device, 'confirmCampusPassage', { id: validationId, expectedVersion: 1, passageId: 'crossing' });
  expect((await call(issued, 'listMyCampusEntries', {})).entries.map(e => e.passageId)).toEqual(['crossing']);
  const { incidentId } = await call(issued, 'createIncident', { signalId: 'help' });
  expect((await call(issued, 'getIncident', { id: incidentId })).incidentId).toBe(incidentId);
  for (const resource of [uid, 'another-employment']) {
    await expect(call({ ...issued, resource }, 'listMyCampusEntries', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
  }
});
