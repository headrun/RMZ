import { randomUUID } from 'node:crypto';
import { domain } from '@rmz/contracts/access-and-safety';
import type { Authority } from '@rmz/contracts/core';
import type { Options, Site, Scope } from '../src/index.ts';

export const site = { tenant: 'orgA', campus: 'campus1' };
export const second = { tenant: 'orgB', campus: 'campus1' };
export const elsewhere = { tenant: 'orgA', campus: 'campus2' };
export const start = Date.parse('2027-02-02T05:00:00Z');
export const instant = (ms: number) => new Date(ms).toISOString();
export const exerciseKey = Buffer.alloc(32, 157);
const permissions = Object.values(domain.operations).map(op => op.permission);

function grant(role: string, principal: string, resource: string, shiftId?: string): Authority {
  return {
    ...site, role, principal, resource, permissions, grantId: 'grant-' + principal, grantVersion: 1,
    sessionId: principal + '-session', ...(shiftId ? { shiftId } : {}),
  };
}

export const employee = grant('employee', 'employee', 'job');
export const visitor = grant('visitor', 'visitor', 'member');
export const guard = grant('guard', 'guard1', 'team', 'morning');
export const other = grant('guard', 'guard2', 'team', 'next');
export const gate = { ...guard, resource: 'gate' };
export const desk = grant('reception', 'desk-staff', 'desk', 'morning');
export const reader = grant('access-reader', 'reader-a', 'gate');
export const supervisor = grant('supervisor', 'supervisor', 'team', 'morning');
export const admin = grant('site-admin', 'admin', site.campus);
export const campaign = { kind: 'DRILL', campaignId: 'drill', templateId: 'exercise', templateVersion: 1 } as const;
export function worker(action: string, scope: Scope = site, resource = scope.campus) {
  const permission = domain.name + '.' + action;
  const role = action === 'resolveVisitorValidation' ? 'visitor-worker' : 'access-worker';
  return { ...grant(role, 'trusted-worker', resource), ...scope, permissions: [permission] };
}

export function durableFixture() {
  let clock = start;
  let provisions = 0;
  const revoked = new Set<string>();
  const expired = new Set<string>();
  const sites: Site[] = [site, second, elsewhere].map(binding => ({
    ...binding, teamId: 'team', escalationMs: 35_000, locationMaxAgeMs: 90_000,
    readers: [
      { readerId: 'gate', principal: 'reader-a', status: 'LIVE', purpose: 'GATE' },
      { readerId: 'desk', principal: 'reader-desk', status: 'LIVE', purpose: 'RECEPTION' },
    ],
    duties: [
      { dutyId: 'first', shiftId: 'morning', principal: 'guard1', zoneId: 'north' },
      { dutyId: 'second', shiftId: 'next', principal: 'guard2', zoneId: 'south' },
    ],
    rounds: [{
      roundId: 'round', dutyId: 'first', startsAt: instant(start), dueAt: instant(start + 600_000),
      checkpointIds: ['p1', 'p2'],
    }],
  }));
  const now = () => clock;
  const active = (actor: Authority) => !revoked.has(actor.grantId) && actor.grantVersion === 1;
  const options: Options = {
    sites, now, active, onDuty: (_, duty) => !expired.has(duty.shiftId),
    entitlement: a => ({
      tenant: a.tenant, campus: a.campus, version: 1, holder: a.principal, entitlementId: 'ent-' + a.principal,
      expiresAt: instant(start + 900_000), kind: a.role === 'visitor' ? 'VISITOR' : 'EMPLOYEE',
      ...(a.role === 'visitor' ? { memberId: 'member' } : { employmentId: 'job' }),
    }),
    eligible: subject => !revoked.has('grant-' + subject.holder),
    provision: () => {
      provisions++;
      return { credentialId: randomUUID(), presentationRef: randomUUID(), expiresAt: instant(now() + 60_000) };
    },
    verifyScan: () => true,
    passage: () => ({ direction: 'IN', occurredAt: instant(now()) }),
    verifyCheckpoint: () => true,
    campaign: () => ({
      ...campaign, message: 'Synthetic exercise', expiresAt: instant(start + 200_000),
      recipients: [
        { ...site, principal: employee.principal, cohort: 'PILOT' },
        { ...site, principal: visitor.principal, cohort: 'ACTIVE_VISITOR' },
        { ...second, principal: 'legacy', cohort: 'LEGACY' },
      ],
    }),
    successor: (a, prior) => a.principal === 'guard2' && prior.principal === 'guard1',
  };
  return { options, active, sites, now, revoked, expired, issued: () => provisions, advance: (ms: number) => { clock += ms; } };
}
