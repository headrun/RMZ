import { commandHeaders, operations, type OperationName } from '@rmz/contracts';
import { importReview } from '@rmz/contracts/identity-and-tenancy';
import { isDeepStrictEqual } from 'node:util';
import { checkServicePool, isServiceName, serviceNames,
  type Deployment, type ServiceName } from '../../../packages/platform-runtime/src/index.ts';
import { lookupCommittedReceipt } from '../../../packages/service-runtime/src/index.ts';
import { identityOptions, setupIdentity } from '../identity/index.ts';
import { withRepairEvidence } from '../media/evidence.ts';
import { commerceOptions, seedCommerce } from '../options/commerce.ts';
import { eventEntrance, twoEntrances } from '../options/commerce/catalogue.ts';
import { communityOptions, seedCommunity } from '../options/community.ts';
import { eventValidation, operationsOptions, recipientValidation, seedOperations,
  seedOperationsFixtures, seedShuttles, visitorValidation } from '../options/operations.ts';
import { parkingValidation } from '../options/operations/access.ts';
import { vehicleReader } from '../options/operations/visitors.ts';
import { tenantContext } from '../portals/tenant/assignment.ts';
import { prepareGuestLink, readParkingGuest, receptionVisits, validateGuestLink, visitorServices,
  type GuestLinkAssignment, type GuestSessionReader, type PilotVisit } from '../visits/index.ts';
import { authorization } from './authorization.ts';
import { connectGateway } from './gateway.ts';
import { importReviews } from './import-reviews.ts';
import { assigned, memberSession } from './grants.ts';
import type { CampusConfiguration, CampusOptions, CampusPersistence, CampusSession } from './types.ts';

export type { CampusConfiguration, CampusRequest, CampusResponse, CampusSession } from './types.ts';
export type { ServiceName } from '../../../packages/platform-runtime/src/index.ts';

const identityService = 'identity-and-tenancy';

export async function createCampusRuntime(config: CampusConfiguration) {
  // Keep the private server and its lazily loaded service factories in the
  // same ESM graph, so a typed domain refusal remains a typed refusal in tsx.
  const { createServiceApp } = await import('../../../packages/platform-runtime/src/index.ts');
  if (config.testScenarios && process.env.NODE_ENV !== 'test') throw new Error('Test scenarios are disabled');
  const security = authorization(config);
  if (config.testScenarios) Object.defineProperty(security.context, 'testScenarios', { value: config.testScenarios });
  const apps = new Map<ServiceName, Awaited<ReturnType<typeof createServiceApp>>>();
  const pools = new Set<CampusPersistence[ServiceName]['pool']>();
  const keys: Buffer[] = [];
  let gateway: ReturnType<typeof connectGateway>['gateway'] | undefined;
  let draining: Promise<void> | undefined;
  function close() {
    return draining ??= (async () => {
      security.stop();
      const results = await Promise.allSettled([
        ...(gateway ? [gateway.close()] : []),
        ...[...apps.values()].map(app => app.close()),
      ]);
      const remaining = await Promise.allSettled([...pools].filter(pool => !pool.ended && !pool.ending)
        .map(pool => pool.end()));
      for (const key of keys) key.fill(0);
      if ([...results, ...remaining].some(result => result.status === 'rejected')) {
        throw new Error('Pilot shutdown incomplete');
      }
    })();
  }

  let phase = 'writers';
  try {
    const persistence = {} as CampusPersistence;
    for (const service of serviceNames) {
      const pool = await config.pool(service);
      if (pools.has(pool)) throw new Error('Shared pilot writer');
      pools.add(pool);
      const key = Buffer.from(config.key(service));
      if (key.length !== 32 || !key.some(Boolean) || keys.some(k => k.equals(key))) throw new Error('Invalid repository key');
      keys.push(key);
      if (!await checkServicePool(pool, service)) throw new Error('Incorrect database owner');
      persistence[service] = { pool, key };
    }

    phase = 'adapters';
    const options: CampusOptions = {
      ...operationsOptions(security.context),
      ...communityOptions(security.context),
      ...commerceOptions(security.context),
      [identityService]: identityOptions(config.admin, config.memberDomain, config.firstAdministrator),
    };
    if (config.testScenarios?.campaign) options['access-and-safety'].campaign = config.testScenarios.campaign;
    options['workplace-services'].evidence = withRepairEvidence(options['workplace-services'].evidence);
    security.context.resolveVisitorValidation = visitorValidation(options, persistence);
    security.context.verifyParkingPass = parkingValidation(options, persistence, security.context);
    if (process.env.NODE_ENV === 'test' && process.env.RMZ_E2E_FIXTURES === '1') {
      if (config.testScenarios) {
        const { prepareMobility } = await import('../options/operations/mobility.ts');
        await prepareMobility(options.mobility);
        const { seedWayfinding } = await import('../options/operations/wayfinding.ts');
        await seedWayfinding(config.testScenarios);
      }
      security.context.readVehiclePasses = vehicleReader(options, persistence, security.context);
    }
    security.context.verifyRecipient = recipientValidation(options, persistence);
    security.context.verifyEventPass = eventValidation(options, persistence, security.context);
    const guest = visitorServices(options, persistence, security.context.assigned);
    security.context.resolveOutstanding = guest.resolveOutstanding;
    const privacyInvitation = process.env.NODE_ENV === 'test' && process.env.RMZ_E2E_FIXTURES === '1' &&
      process.env.RMZ_E2E_PRIVACY_GUEST === '1' && config.testScenarios && !config.memberDomain
      ? (await import('../visits/guest-privacy.ts')).guestPrivacy(options, persistence, security.context) : undefined;
    const identity = await setupIdentity(options[identityService], persistence[identityService]);
    for (const service of serviceNames) {
      // service is selected exclusively from the closed platform registry.
      // The mapped options type above ties every entry to its own factory.
      const deployment = {
        service, options: options[service], ...persistence[service], ...security.adapters(service),
        ...(service === identityService && { authorizeBootstrap: async () => false }),
      } as Deployment;
      phase = service;
      apps.set(service, await createServiceApp(deployment));
    }

    phase = 'commerce fixtures';
    const { eventId, paidEventId, activeEventId } = await seedCommerce(options, persistence);
    phase = 'community fixtures';
    const { publicationId } = await seedCommunity(options, persistence, eventId, paidEventId, activeEventId);
    phase = 'operations fixtures';
    await seedOperationsFixtures(options, persistence, assigned);
    phase = 'shuttle fixtures';
    await seedShuttles(options, persistence);
    let day: number;
    let visit: Promise<PilotVisit | undefined> | undefined;
    function dailyInvitation() {
      const today = Math.floor((Date.now() + 330 * 60_000) / 86_400_000);
      if (!visit || today !== day) {
        day = today;
        visit = seedOperations(options, persistence, assigned).catch(() => {
          if (day === today) visit = undefined;
          throw new Error('Pilot visit unavailable');
        });
      }
      return visit;
    }
    let guestReader: GuestSessionReader | undefined;
    security.init(identity,
      (link, scoped, sessionId) => link ? seedOperations(options, persistence, scoped, link, sessionId) : dailyInvitation(),
      guest.outstandingVisits, (actor, scoped) => receptionVisits(options, persistence, actor, scoped, guestReader),
      (memberId, scoped) => readParkingGuest(options, persistence, scoped, memberId, guestReader));
    phase = 'gateway';
    const connected = connectGateway(security, apps, options);
    const { importStatus, ...reviews } = importReviews(security, options, persistence);
    gateway = connected.gateway;
    await gateway.ready();

    async function context(session: CampusSession) {
      const signal = AbortSignal.timeout(10_000);
      const { rows, visit, outstanding, owners } = await security.select(session, signal);
      const authorities = rows.map(item => item.authority);
      const [primary, tower] = rows;
      if (!primary) return { authorities };
      async function recheck() {
        const fresh = await security.select(session, signal);
        return isDeepStrictEqual(authorities, fresh.rows.map(row => row.authority));
      }
      if (memberSession(session)) {
        const profile = await identity.members?.profile(session.principal, session.sessionId, signal);
        if (!profile || profile.displayName !== 'Employee ' + primary.authority.resource.slice(0, 8).toUpperCase() ||
          !await recheck()) return { authorities: [] };
        return { authorities, member: { displayName: profile.displayName } };
      }
      if (session.staff && session.portal === 'front-office' && owners) {
        const duties = owners.handover(session.staff);
        if (!await owners.current(signal) || !await recheck()) return { authorities: [] };
        return { authorities, duties };
      }
      if (session.portal === 'visitor' && outstanding) {
        return { authorities, outstandingVisitor: outstanding.map(({ proof, grants: [owner, desk] }) => ({
          ...proof, grantId: owner.authority.grantId, grantActive: owner.grantActive,
          sessionActive: owner.sessionActive, sessionExpiresAtMs: owner.sessionExpiresAtMs,
          ...(desk && { towerGrantId: desk.authority.grantId }),
        })) };
      }
      if (session.portal === 'visitor' && visit && tower) {
        const { parkingPayer, ...invitation } = visit;
        const payer = rows[2];
        return { authorities, visitor: {
          ...invitation, grantId: primary.authority.grantId, parentGrantId: primary.authority.grantId,
          towerGrantId: tower.authority.grantId, grantActive: primary.grantActive,
          sessionActive: primary.sessionActive, sessionExpiresAtMs: primary.sessionExpiresAtMs,
          ...(parkingPayer && payer && { parkingPayer: { ...parkingPayer,
            grantId: payer.authority.grantId, parentGrantId: primary.authority.grantId } }),
        } };
      }
      if (session.portal === 'tenant') {
        const roster = await identity.members?.roster(session.sessionId, signal) ?? [];
        const people = roster.filter(person => person.status === 'ACTIVE').map(person => ({
          id: person.employmentId, label: person.displayName, expectedVersion: person.version,
          principal: person.principal, codeEligible: person.codeEligible,
        }));
        if (!await recheck()) return { authorities: [] };
        return { authorities, tenant: tenantContext(primary.authority, primary, people, authorities, config.memberDomain) };
      }
      if (twoEntrances && session.portal === 'partner') {
        const operator = authorities.find(a => a.role === 'organiser' && a.resource === 'organiser-a' &&
          a.shiftId && a.permissions.includes(operations.validateEventTicket.permission));
        if (operator) return { authorities, eventEntrance: eventEntrance(operator.shiftId) };
      }
      if (session.portal === 'admin') return { authorities, admin: {
        publicationId, ...(identity.members && config.staffDirectory && { staffEnabled: true as const }),
        ...(config.memberDomain && { exercisesDisabled: true as const }),
        ...(identity.nominee && { registration: identity.nominee.registration }),
      } };
      return { authorities };
    }

    async function outcome(session: CampusSession, grantId: string, operation: string, id: string) {
      const pending = { operation, id, status: 'PENDING' as const };
      if (!Object.hasOwn(operations, operation) || !commandHeaders.shape['idempotency-key'].safeParse(id).success) return pending;
      if (operation === 'importEmployees' && importReview.request.safeParse({ operation, id }).success) {
        return importStatus(session, grantId, id);
      }
      const name = operation as OperationName;
      const { permission, method } = operations[name];
      const service = permission.split('.')[0];
      if (method !== 'POST' || !isServiceName(service)) return pending;
      const signal = AbortSignal.timeout(10_000);
      const { rows, visit, outstanding, owners } = await security.select(session, signal);
      const grant = rows.find(row => row.authority.grantId === grantId);
      if (!grant || !grant.authority.permissions.includes(permission)) return pending;
      const remaining = outstanding?.find(row => row.grants.includes(grant))?.proof;
      return security.requests.run({ grant, rows, session, visit, remaining, signal, owners }, async () => {
        if (!await security.bindDuty(grant.authority, signal)) return pending;
        const verify = (actor: typeof grant.authority, action: string) =>
          action === permission && security.verify(actor, action, signal, service);
        const status = await security.serialize(service, signal, () =>
          lookupCommittedReceipt({ ...persistence[service], verify }, grant.authority, name, id, 'status'));
        return status !== 'PENDING' && await security.verify(grant.authority, permission, signal)
          ? { operation, id, status } : pending;
      });
    }

    const guestLinks = {
      bindReader(reader: GuestSessionReader) {
        if (guestReader || !reader) throw new Error('Invalid guest session reader');
        guestReader = reader;
      },
      async prepare(session: CampusSession, grantId: string, request: { id: string; memberId: string }) {
        if (!memberSession(session)) return;
        const signal = AbortSignal.timeout(10_000);
        const { rows, owners } = await security.select(session, signal);
        const grant = rows.find(row => row.authority.grantId === grantId);
        if (!grant || !owners || grant.authority.resource !== 'tower-a') return;
        const permission = operations.createVisit.permission;
        return security.requests.run({ grant, rows, session, signal, owners }, () =>
          security.serialize('visitors-and-parcels', signal, async () => {
            if (!await security.verify(grant.authority, permission, signal)) return;
            const link = await prepareGuestLink(options, persistence, owners.assigned, grant.authority, request,
              guest.outstandingVisits);
            if (link && await security.verify(grant.authority, permission, signal)) return link;
          }));
      },
      async validate(link: GuestLinkAssignment) {
        const signal = AbortSignal.timeout(10_000);
        const owners = await security.directory(signal);
        return security.directoryScope.run(owners, () =>
          security.serialize('visitors-and-parcels', signal, async () =>
            await validateGuestLink(options, persistence, owners.assigned, link, guest.outstandingVisits) &&
              await owners.current(signal)));
      },
    };

    return {
      identity, guestLinks, request: connected.request, outcome, close, context, ...reviews,
      ...(privacyInvitation && { privacyInvitation }),
      async ready() {
        await connected.gateway.ready();
        for (const service of serviceNames) {
          await apps.get(service)!.ready();
          if (!await checkServicePool(persistence[service].pool, service)) throw new Error('Writer unavailable');
        }
        return apps.size;
      },
      async authorities(session: CampusSession) { return (await context(session)).authorities; },
      async metadata(session: CampusSession) {
        const { authorities: _authorities, ...metadata } = await context(session);
        return metadata;
      },
    };
  } catch {
    await close().catch(() => {});
    // Do not leak DB credentials, grant metadata or raw provider errors.
    throw new Error('Pilot service initialization failed during ' + phase);
  }
}
