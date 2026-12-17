// W-13 • node_modules/.bin/tsx tests/journeys/visitor-restart.integration.ts
// Each phase replaces all three service instances, gateway, clients and PostgreSQL connections.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { operations, type Authority, type Input } from '@rmz/contracts';
import { domain as access } from '@rmz/contracts/access-and-safety';
import { domain as notifications } from '@rmz/contracts/notifications';
import { domain as visits } from '@rmz/contracts/visitors-and-parcels';
import type { GrantRecord } from '../../packages/auth-rbac/src/index.ts';
import { createPublisher, type Delivery } from '../../packages/events/src/index.ts';
import { createPostgresService as createAccess, type Entitlement } from '../../services/access-and-safety/src/index.ts';
import { buildGateway } from '../../services/api-edge-bff/src/index.ts';
import { createPostgresService as createNotifications } from '../../services/notifications/src/index.ts';
import type { ReceptionProof } from '../../services/notifications/src/postgres.ts';
import { createPostgresService as createVisitors } from '../../services/visitors-and-parcels/src/index.ts';
import { withDatabases } from '../postgres/harness.ts';
import { localClient } from './local-sdk.ts';
import { visitorAuthority } from './visitor-authority.ts';

const site = { tenant: 'tenant-a', campus: 'campus-a' };
const desk = 'tower-a';
const command = () => ({ idempotencyKey: randomUUID() });
const denied = { code: 'FORBIDDEN' };
const claimPermission = 'notifications.claimAttempt';
const lookupPermission = 'notifications.lookupAttempt';
const scanPermission = 'access-and-safety.resolveVisitorValidation';
const entitlementPermission = 'visitors-and-parcels.lookupVisitEntitlement';

void withDatabases([visits.name, access.name, notifications.name], async db => {
  const { active, authorizer, deadline, issue, register, verify } = visitorAuthority();
  const keys = { visits: randomBytes(32), access: randomBytes(32), notifications: randomBytes(32) };
  const grant = (principal: string, role: string, permissions: string[], resource = desk) => register({
    ...site, principal, role, resource, permissions, sessionId: randomUUID(), grantId: randomUUID(), grantVersion: 1,
    ...(role === 'reception' ? { shiftId: randomUUID() } : {}),
  });
  const host = grant('host-a', 'employee', [operations.createVisit.permission, operations.listExpectedVisitors.permission]);
  const receptionist = (id: string) => grant(id, 'reception', [
    operations.validateCampusPass.permission, operations.checkInVisitor.permission, operations.getVisitorOperationStatus.permission,
  ]);
  const first = receptionist('desk-one');
  const incoming = receptionist('desk-two');
  const unrelated = receptionist('desk-three');
  const scanner = grant('scan-lookup', 'visitor-worker', [scanPermission]).authority;
  const reader = grant('visit-lookup', 'visit-worker', [entitlementPermission, 'events.consume']).authority;
  const publisher = grant('publisher', 'outbox-publisher', ['events.publish']).authority;
  const inbox = grant('subscriber', 'notification-worker', ['events.consume']).authority;
  const worker = () => grant('dispatch', 'notification-worker', [claimPermission, lookupPermission]);
  const source = grant(visits.name, 'notification-source', [operations.getNotificationStatus.permission]).authority;
  const adapter = grant('synthetic-sms', 'notification-adapter', [
    operations.recordNotificationReceipt.permission, operations.getNotificationReceipt.permission,
  ]).authority;
  const local = (scope: typeof site) => scope.tenant === site.tenant && scope.campus === site.campus;
  const validHost = (proof: Pick<ReceptionProof, 'tenant' | 'campus' | 'resource' | 'hostId' | 'grantId' | 'grantVersion'>) =>
    local(proof) && proof.resource === desk && active(host.authority) && proof.hostId === host.authority.principal
      && proof.grantId === host.authority.grantId && proof.grantVersion === host.authority.grantVersion;
  let guest: GrantRecord | undefined;
  let transferred = false;

  function start() {
    const visitorPool = db[visits.name].pool;
    const notificationPool = db[notifications.name].pool;
    const trace: NonNullable<Parameters<typeof localClient>[4]> = {
      disconnected: new Map(), notReceived: new Map(), responses: [],
    };
    const observations = new Map<string, { operator: string; scan: Input<'validateCampusPass'> }>();
    // Fresh projection populated from S05 before entering S03. Never acquire S05's lock recursively.
    let entitlement: Entitlement | undefined;
    const passes = createAccess({
      active, sites: [{
        ...site, teamId: 'security', rounds: [], duties: [], escalationMs: 30_000, locationMaxAgeMs: 60_000,
        readers: [{ readerId: desk, principal: 'reader-a', purpose: 'RECEPTION', status: 'LIVE' }],
      }],
      entitlement: actor => guest && actor.sessionId === guest.authority.sessionId ? entitlement : undefined,
      eligible: subject => !!guest && active(guest.authority) && isDeepStrictEqual(subject, entitlement),
      provision: () => ({ credentialId: randomUUID(), presentationRef: randomUUID(), expiresAt: deadline }),
      verifyScan: (actor, scan) => {
        const seen = observations.get(scan.scanId);
        return seen?.operator === actor.sessionId && isDeepStrictEqual(seen.scan, scan);
      },
    }, { pool: db[access.name].pool, key: keys.access, verify });
    const visitors = createVisitors({
      active, isHostActive: validHost,
      resolveGuest: request => validHost(request) && request.guestId === 'guest-a' ? 'ELIGIBLE' : 'INELIGIBLE',
      resolveMeetingPlace: request => local(request) && request.meetingPlaceId === 'room-a' ? desk : undefined,
      resolveVisitorValidation: request => passes.run(scanner, scanPermission, service => service.resolveVisitorValidation(request)),
      successor: (next, original, operation) => transferred && !active(first.authority)
        && next.sessionId === incoming.authority.sessionId && original.principal === first.authority.principal
        && original.shiftId === first.authority.shiftId && operation === 'checkInVisitor',
    }, { pool: visitorPool, key: keys.visits, verify });
    async function refreshEntitlement() {
      assert.ok(guest);
      const memberId = guest.authority.resource;
      entitlement = await visitors.run(reader, entitlementPermission, service =>
        service.lookupVisitEntitlement({ ...site, memberId }));
      assert.equal(entitlement.holder, guest.authority.principal);
    }
    const app = buildGateway({
      domains: [visits, access], verify: authorizer,
      authorizeResource: async ({ authority: actor, operation, input }) => {
        if (!local(actor) || !active(actor)) return false;
        if (operation === 'issueCampusCredential') return actor.sessionId === guest?.authority.sessionId;
        if (actor.resource !== desk) return false;
        if (operation === 'createVisit' || operation === 'listExpectedVisitors') return actor.sessionId === host.authority.sessionId;
        if (actor.role !== 'reception') return false;
        if (operation === 'validateCampusPass') return input.readerId === desk;
        if (operation === 'checkInVisitor') return input.memberId === guest?.authority.resource;
        return operation === 'getVisitorOperationStatus';
      },
      dispatch: { [visits.name]: visitors.dispatch, [access.name]: passes.dispatch },
    });
    const clients: ReturnType<typeof localClient>[] = [];
    const client = (record: GrantRecord) => {
      const sdk = localClient(app, record.authority, issue(record), undefined, trace);
      clients.push(sdk);
      return sdk;
    };
    const sender = createPublisher({ service: visits.name, pool: visitorPool, verify });
    const alerts = createNotifications({
      arrivals: {
        confirmArrival: event => visitors.run(reader, 'events.consume', service => service.confirmArrival(event)),
        eligibleUntil: async proof => validHost(proof) ? deadline : null,
      },
      active, resolveHostAlert: proof => validHost(proof)
        ? { channel: 'SMS', accountId: adapter.principal, expiresAt: deadline } : undefined,
      isEligible: intent => intent.purpose === 'HOST_ARRIVAL' && intent.recipientId === host.authority.principal
        && !!intent.arrival && validHost(intent.arrival),
    }, { pool: notificationPool, key: keys.notifications, verify });
    const status = async (id: string) => operations.getNotificationStatus.output.parse(await alerts.dispatch({
      ...site, domain: notifications.name, operation: 'getNotificationStatus', authority: source,
      correlationId: randomUUID(), input: { id },
    }));
    return {
      client, trace, observations, refreshEntitlement, sender, alerts, status,
      async close() { clients.forEach(sdk => sdk.close()); await app.close(); },
    };
  }

  async function phase<T>(work: (services: ReturnType<typeof start>) => Promise<T>) {
    const services = start();
    try { return await work(services); }
    finally {
      await services.close();
      await Promise.all(Object.values(db).map(database => database.restart()));
    }
  }

  const startsAt = new Date(Date.now() - 60_000).toISOString();
  const checkIn = await phase(async ({ client, refreshEntitlement, observations }) => {
    const visit = await client(host).call('createVisit', {
      startsAt, endsAt: deadline, invitationId: randomUUID(), meetingPlaceId: 'room-a',
      guests: [{ guestId: 'guest-a', channel: 'EMAIL' }],
    }, command());
    const [member] = visit.members;
    assert.equal(member.state, 'EXPECTED');
    guest = grant(member.guestId, 'visitor', [operations.issueCampusCredential.permission], member.memberId);
    await refreshEntitlement();
    const issued = await client(guest).call('issueCampusCredential', { issuanceId: randomUUID(), medium: 'ROTATING_QR' }, command());
    const scan = { readerId: desk, scanId: randomUUID(), presentationRef: issued.presentationRef };
    observations.set(scan.scanId, { operator: first.authority.sessionId, scan });
    const validation = await client(first).call('validateCampusPass', scan, command());
    assert.equal(validation.purpose, 'RECEPTION');
    return { id: visit.id, memberId: member.memberId, expectedVersion: member.version, validationId: validation.validationId };
  });

  const request = command();
  const lookup = { id: request.idempotencyKey };
  await phase(async ({ client, trace, refreshEntitlement }) => {
    await refreshEntitlement();
    await assert.rejects(client(incoming).call('checkInVisitor', checkIn, command()), denied);
    trace.disconnected.set(lookup.id, 'after');
    await assert.rejects(client(first).call('checkInVisitor', checkIn, request), { code: 'UNKNOWN_OUTCOME', retry: 'LOOKUP' });
    assert.equal(trace.responses.at(-1)?.status, 200);
  });

  // Keep only the operation reference for reconciliation. The replacement never resubmits the original scan.
  const queued = await phase(async ({ client, sender, alerts, status }) => {
    const outgoing = client(first);
    const next = client(incoming);
    await assert.rejects(next.call('getVisitorOperationStatus', lookup), denied);
    first.grantActive = false;
    await assert.rejects(outgoing.call('getVisitorOperationStatus', lookup), denied);
    await assert.rejects(next.call('getVisitorOperationStatus', lookup), denied);
    transferred = true;
    await assert.rejects(client(unrelated).call('getVisitorOperationStatus', lookup), denied);
    const { outcome } = await next.call('getVisitorOperationStatus', lookup);
    assert.equal(outcome.state, 'COMMITTED');
    assert.equal(outcome.version, 2);
    const list = await client(host).call('listExpectedVisitors', { from: startsAt, until: deadline, visitId: checkIn.id });
    assert.equal(list.visits[0].arrivalCount, 1);
    let delivery: Delivery | undefined;
    let failure: unknown;
    const result = await sender.publishNext(publisher, async (event, resource) => {
      try {
        assert.equal(event.type, 'visitor.arrival-confirmed');
        assert.equal(event.causationid, lookup.id);
        assert.equal(event.data.arrivalId, outcome.resultId);
        delivery = { producer: visits.name, event, resource };
        assert.equal(await alerts.consumeArrival(inbox, delivery), 'APPLIED');
        return 'ACK';
      } catch (error) { failure = error; throw error; }
    });
    if (failure) throw failure;
    assert.equal(result, 'PUBLISHED');
    assert.ok(delivery);
    const alert = await status(outcome.resultId);
    assert.equal(alert.state, 'QUEUED');
    return { delivery, alert };
  });

  const ref = { ...site, resource: desk, id: queued.alert.id };
  const originalWorker = worker();
  const claimed = await phase(async ({ sender, alerts, status }) => {
    assert.equal(await sender.publishNext(publisher, async () => 'ACK'), 'IDLE');
    assert.deepEqual(await status(ref.id), queued.alert);
    assert.equal(await alerts.consumeArrival(inbox, queued.delivery), 'DUPLICATE');
    assert.deepEqual(await status(ref.id), queued.alert);
    await assert.rejects(alerts.run(originalWorker.authority, claimPermission,
      service => service.claimAttempt({ ...ref, resource: 'tower-b' })), denied);
    const attempt = await alerts.run(originalWorker.authority, claimPermission, service => service.claimAttempt(ref));
    assert.ok(attempt);
    assert.equal(attempt.recipientRef, host.authority.principal);
    assert.equal(attempt.channel, 'SMS');
    return attempt;
  });

  originalWorker.grantActive = false;
  const receipt = await phase(async ({ alerts, status }) => {
    const recover = (actor: Authority) => alerts.run(actor, lookupPermission, service => service.lookupAttempt(ref));
    await assert.rejects(recover(originalWorker.authority), denied);
    const replacement = worker().authority;
    const recovered = await recover(replacement);
    assert.equal(recovered.attemptId, claimed.attemptId);
    assert.equal(recovered.providerKey, claimed.providerKey);
    await assert.rejects(alerts.run(replacement, claimPermission, service => service.claimAttempt(ref)), { code: 'CONFLICT' });
    assert.equal((await status(ref.id)).state, 'DISPATCHING');
    // Simulate an ambiguous result locally. No connector is invoked or delivery asserted.
    const input: Input<'recordNotificationReceipt'> = {
      id: ref.id, expectedVersion: recovered.version, attemptId: recovered.attemptId,
      receiptId: randomUUID(), observedAt: new Date().toISOString(), outcome: 'UNKNOWN',
    };
    return operations.recordNotificationReceipt.output.parse(await alerts.dispatch({
      ...site, domain: notifications.name, operation: 'recordNotificationReceipt', authority: adapter,
      correlationId: randomUUID(), operationId: randomUUID(), input,
    }));
  });
  await phase(async ({ alerts, status }) => {
    const found = await alerts.dispatch({
      ...site, domain: notifications.name, operation: 'getNotificationReceipt', authority: adapter,
      correlationId: randomUUID(), input: { id: receipt.id },
    });
    assert.deepEqual(found, receipt);
    assert.equal(receipt.attemptId, claimed.attemptId);
    assert.equal(receipt.outcome, 'UNKNOWN');
    assert.equal(await alerts.consumeArrival(inbox, queued.delivery), 'DUPLICATE');
    assert.equal((await status(ref.id)).state, 'UNKNOWN');
    await assert.rejects(alerts.run(worker().authority, claimPermission, service => service.claimAttempt(ref)), { code: 'CONFLICT' });
  });
  console.log('PASS W-13 PostgreSQL restart. Lost check-in acknowledgement, scoped shift transfer, one queued alert, duplicate delivery, one recovered claim, persisted UNKNOWN receipt, zero provider calls.');
});
