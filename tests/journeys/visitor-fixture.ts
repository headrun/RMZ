import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { onTestFinished, vi } from 'vitest';
import { operations, type Authority, type Input, type OperationName } from '@rmz/contracts';
import { domain as accessDomain } from '@rmz/contracts/access-and-safety';
import { domain as notificationDomain } from '@rmz/contracts/notifications';
import { domain as visitorDomain } from '@rmz/contracts/visitors-and-parcels';
import type { ApiClient } from '../../packages/api-clients/src/index.ts';
import {
  createAuthorizer, createTokenIssuer, type GrantBinding, type GrantRecord,
} from '../../packages/auth-rbac/src/index.ts';
import { buildGateway } from '../../services/api-edge-bff/src/index.ts';
import { createService as createAccess } from '../../services/access-and-safety/src/index.ts';
import { createService as createNotifications } from '../../services/notifications/src/index.ts';
import { createService as createVisitors } from '../../services/visitors-and-parcels/src/index.ts';
import { localClient, origin } from './local-sdk.ts';

const site = { tenant: 'tenant-a', campus: 'campus-a' };
const desk = 'tower-a';
const start = Date.parse('2026-12-16T08:00:00Z');
const at = (offset: number) => new Date(start + offset).toISOString();
const invitation: Input<'createVisit'> = {
  invitationId: 'invitation-a', meetingPlaceId: 'room-a', startsAt: at(-60_000), endsAt: at(600_000),
  guests: [{ guestId: 'guest-a', channel: 'EMAIL' }],
};
const device = {
  bindingId: 'binding-host', registrationRef: 'registration-host', app: 'employee', platform: 'IOS',
} as const;
const ownSite = (value: typeof site) => value.tenant === site.tenant && value.campus === site.campus;

export const command = () => ({ idempotencyKey: randomUUID() });

/** In-process SDK and services with synthetic Identity, device observations and dependency lookups. */
export async function invite() {
  let time = start;
  const now = () => time;
  const records = new Map<string, GrantRecord>();
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const window = { kid: 'ephemeral', notBeforeMs: start - 60_000, signUntilMs: start + 600_000, verifyUntilMs: start + 900_000 };
  const realm = { issuer: 'synthetic-identity', audience: 'campus-gateway', now };
  const issue = createTokenIssuer({ ...realm, key: { ...window, privateKey } });
  const writer = vi.fn(async (binding: GrantBinding) => records.get(binding.sessionId) ?? null);
  // Deliberately remains positive after grant revocation.
  const cache = vi.fn(async () => 1);
  const verify = createAuthorizer({ ...realm, keys: [{ ...window, publicKey }], writer, cache });
  function active(actor: Authority) {
    const record = records.get(actor.sessionId);
    return !!record?.sessionActive && record.grantActive && record.sessionExpiresAtMs > time
      && (record.grantEndsAtMs ?? Infinity) > time && isDeepStrictEqual(record.authority, actor);
  }

  // Simulated independent ingress records. Absence in an in-memory service alone proves nothing.
  const notReceived = new Map<string, string>();
  const scans = new Map<string, { sessionId: string; input: Input<'validateCampusPass'> }>();
  const order = { resourceId: 'original-order', kind: 'ORDER', expiresAt: at(60_000) } as const;
  const visitors: ReturnType<typeof createVisitors> = createVisitors({
    now, active,
    isHostActive: scope => ownSite(scope) && scope.resource === desk && scope.hostId === host.actor.principal
      && scope.grantId === host.actor.grantId && scope.grantVersion === host.actor.grantVersion && active(host.actor),
    resolveGuest: request => ownSite(request) && request.guestId === 'guest-a' ? 'ELIGIBLE' : 'INELIGIBLE',
    resolveMeetingPlace: request => ownSite(request) && request.meetingPlaceId === invitation.meetingPlaceId ? desk : undefined,
    resolveVisitorValidation: request => access.resolveVisitorValidation(request),
    resolveOutstanding: request => ownSite(request) && request.guestId === 'guest-a'
      && request.id === created.id && request.memberId === member.memberId
      && request.kind === order.kind && request.resourceId === order.resourceId
      ? { ...request, open: true, openedAt: at(-1_000), expiresAt: order.expiresAt, version: 2 } : undefined,
    reconcileMissing: (actor, id) => notReceived.get(id) === actor.sessionId
      ? { state: 'NOT_RECEIVED' } : { state: 'REVIEW', caseId: 'case-a' },
    successor: (next, previous, operation) => next.principal === 'desk-two'
      && previous.principal === 'desk-one' && operation === 'checkInVisitor' && !active(first.actor),
  });
  const access = createAccess({
    now, active,
    sites: [{
      ...site, teamId: 'security-a', rounds: [], escalationMs: 30_000, locationMaxAgeMs: 60_000,
      readers: [
        { readerId: 'gate-a', principal: 'gate-reader', purpose: 'GATE', status: 'LIVE' },
        { readerId: desk, principal: 'desk-reader', purpose: 'RECEPTION', status: 'LIVE' },
      ],
      duties: [{ dutyId: 'post-a', principal: 'guard-a', shiftId: 'shift-guard-a', zoneId: 'gate-a' }],
    }],
    onDuty: (scope, duty) => ownSite(scope) && duty.shiftId === guard.actor.shiftId && active(guard.actor),
    entitlement: actor => visitors.lookupVisitEntitlement({ ...actor, memberId: actor.resource }),
    provision: (_actor, subject) => ({
      credentialId: randomUUID(), presentationRef: randomUUID(),
      expiresAt: new Date(Math.min(now() + 60_000, Date.parse(subject.expiresAt))).toISOString(),
    }),
    eligible: subject => {
      if (!subject.memberId || !active(guest.actor) || subject.holder !== guest.actor.principal
        || subject.memberId !== guest.actor.resource) return false;
      const current = visitors.lookupVisitEntitlement({ ...subject, memberId: subject.memberId });
      return subject.holder === current.holder && subject.entitlementId === current.entitlementId
        && Date.parse(current.startsAt) <= now();
    },
    verifyScan: (actor, input) => {
      const observation = scans.get(input.scanId);
      return observation?.sessionId === actor.sessionId && isDeepStrictEqual(observation.input, input);
    },
  });
  const notifications = createNotifications({
    clock: now, active,
    verifyRegistration: (ref, actor) => ref === device.registrationRef && actor.sessionId === host.actor.sessionId
      ? { app: device.app, platform: device.platform, installationId: 'host-device', expiresAt: at(600_000) } : undefined,
    isEligible: (intent, owner) => !!owner && active(owner) && ownSite(intent) && intent.resource === desk
      && intent.recipientId === owner.principal && intent.purpose === 'HOST_ARRIVAL',
  });

  const cookies = new Map<string, string>();
  const app = buildGateway({
    domains: [visitorDomain, accessDomain, notificationDomain], verify,
    authorizeResource: async ({ authority, operation, input }) => {
      if (!active(authority)) return false;
      switch (operation) {
        case 'getVisitorItinerary': return authority.resource === input.memberId;
        case 'getOutstandingVisitService': return authority.resource === input.resourceId;
        case 'issueCampusCredential': return authority.role === 'visitor' && authority.resource === member.memberId;
        case 'validateCampusPass': return authority.resource === input.readerId;
        default: return authority.resource === desk || (authority.role === 'guard' && authority.resource === 'gate-a');
      }
    },
    dispatch: {
      [visitorDomain.name]: visitors.dispatch, [accessDomain.name]: access.dispatch,
      [notificationDomain.name]: notifications.dispatch,
    },
    browser: {
      origin, verifyBootstrap: async () => false,
      resolveSession: async (cookie, csrf) => !csrf || csrf === 'challenge-a' ? cookies.get(cookie) : undefined,
    },
  });
  const clients: ApiClient[] = [];
  onTestFinished(async () => {
    for (const client of clients) client.close();
    await app.close();
  });

  const disconnected = new Map<string, 'before' | 'after'>();
  const responses: { status: number; conditional: boolean; correlationId: string | undefined }[] = [];

  function signIn(principal: string, role: string, resource: string, allowed: OperationName[], scope = site) {
    const actor: Authority = {
      ...scope, principal, role, resource, sessionId: randomUUID(), grantId: randomUUID(), grantVersion: 1,
      ...(['guard', 'reception'].includes(role) ? { shiftId: 'shift-' + principal } : {}),
      permissions: allowed.map(key => operations[key].permission),
    };
    const record: GrantRecord = {
      authority: structuredClone(actor), sessionActive: true, grantActive: true, mfaVerified: false, level: 2,
      sessionExpiresAtMs: start + 600_000, grantStartsAtMs: start - 60_000, grantEndsAtMs: start + 600_000,
    };
    records.set(actor.sessionId, record);
    const token = issue(record);
    const web = role === 'visitor';
    const cookie = randomUUID();
    if (web) cookies.set(cookie, token);
    const api = localClient(app, actor, token, web ? cookie : undefined, { disconnected, notReceived, responses });
    clients.push(api);
    return { api, record, actor };
  }

  const host = signIn('host-a', 'employee', desk, [
    'createVisit', 'listExpectedVisitors', 'bindNotificationDevice', 'resolveNotificationHint',
  ]);
  const guard = signIn('guard-a', 'guard', 'gate-a', ['validateCampusPass', 'checkInVisitor']);
  const receptionist = (principal: string, scope = site) => signIn(principal, 'reception', desk, [
    'validateCampusPass', 'resolveVisitorScan', 'checkInVisitor', 'checkOutVisitor',
    'listExpectedVisitors', 'getVisitorOperationStatus',
  ], scope);
  const first = receptionist('desk-one');
  const second = receptionist('desk-two');
  const binding = await host.api.call('bindNotificationDevice', device, command());
  const created = await host.api.call('createVisit', invitation, command());
  const member = created.members[0];
  const visit = { id: created.id, memberId: member.memberId };
  const visitor = (principal = member.guestId, scope = site) =>
    signIn(principal, 'visitor', member.memberId, ['getVisitorItinerary', 'issueCampusCredential'], scope);
  const guest = visitor();
  // One visit member grant covers the itinerary and pass. It has no order permissions.
  const outstanding = { ...visit, kind: order.kind, resourceId: order.resourceId };
  const orderClient = () => signIn(member.guestId, 'visitor', order.resourceId, ['getOutstandingVisitService']);
  const list = { from: invitation.startsAt, until: invitation.endsAt, visitId: created.id };
  async function scan(operator: typeof first) {
    const credential = await guest.api.call('issueCampusCredential', { issuanceId: randomUUID(), medium: 'ROTATING_QR' }, command());
    const input = { readerId: operator.actor.resource, scanId: randomUUID(), presentationRef: credential.presentationRef };
    scans.set(input.scanId, { sessionId: operator.actor.sessionId, input });
    const validation = await operator.api.call('validateCampusPass', input, command());
    return {
      credential, validation,
      checkIn: { ...visit, validationId: validation.validationId, expectedVersion: member.version },
    };
  }
  function consume(event: unknown) {
    const confirmation = visitors.confirmArrival(event);
    return notifications.consumeArrival(event, {
      ...confirmation, channel: 'PUSH', accountId: 'synthetic-notifier', expiresAt: at(180_000),
      bindingId: binding.id, target: 'VISIT', targetId: confirmation.visitId,
    });
  }

  return {
    host, guest, guard, first, second, visitors, notifications, member, binding, visit, list,
    outstanding, orderClient, visitor, receptionist, scan, consume, writer, cache, disconnected, responses,
    advance: (ms: number) => { time += ms; },
  };
}
