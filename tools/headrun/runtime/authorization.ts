import { AsyncLocalStorage } from 'node:async_hooks';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { operations, type Authority, type Input, type OperationName } from '@rmz/contracts';
import { createAuthorizer, createTokenIssuer, type GrantRecord } from '../../../packages/auth-rbac/src/index.ts';
import { matches } from '../../../packages/auth-rbac/src/grant.ts';
import { isServiceName, serviceNames, type ServiceName } from '../../../packages/platform-runtime/src/index.ts';
import type { GatewayCall } from '../../../packages/service-runtime/src/index.ts';
import type { DeploymentGatewayOptions } from '../../../services/api-edge-bff/src/index.ts';
import type { DirectoryRead, IdentityFactor } from '../auth/store.ts';
import { headrunDomain } from '../edge/otp.ts';
import { adminBinding, allowedIdentitySample, employeeBinding, importRecipientAllowed, importSourceAllowed } from '../identity/index.ts';
import { bindGateFeed } from '../options/operations/reader.ts';
import { approvedPrice, eventEntrance } from '../options/commerce/catalogue.ts';
import { outstandingCurrent, receptionCurrent, refreshVisitor, visitorCurrent, type GuestLinkAssignment,
  type PilotOutstanding, type PilotVisit, type ReceptionVisit } from '../visits/index.ts';
import { ownerDirectory, type OwnerDirectory } from './directory.ts';
import { assigned, assignmentMatches, campus, dutyAssignment, employeeAssignments, evaluatorSession, grants,
  linkedGuest, memberGrants, memberSession, privileged, remainingGrants, selectsDuty, staffGrants, tenant,
  tenantGrants } from './grants.ts';
import type { CampusConfiguration, CampusSession, FixtureContext } from './types.ts';

type Authorized = GatewayCall & { authority: Authority };
type Attempt = {
  readonly session: CampusSession;
  readonly grant: GrantRecord;
  readonly rows?: GrantRecord[];
  readonly owners?: OwnerDirectory;
  visit?: PilotVisit;
  receptionVisits?: readonly ReceptionVisit[];
  vehiclePasses?: FixtureContext['vehiclePasses'];
  readonly remaining?: PilotOutstanding;
  readonly signal: AbortSignal;
  call?: Authorized;
  workload?: string;
  proof?: string;
};

// The linked observation encodes one S05 member reference. It is not a
// credential. A prior parking session may be appended for a repeat entry.
function parkingEntry(call?: Authorized) {
  if (!call || call.domain !== 'mobility' || !['parking', 'valet'].includes(call.authority.role) ||
    call.operation !== 'identifyParkingVehicle' && call.operation !== 'openParkingSession') return;
  const { proof } = operations[call.operation].input.parse(call.input);
  if ('observationId' in proof && proof.observationId.startsWith('entry-guest')) return proof.observationId;
}

const memberObservation = /^entry-guest-m([a-f0-9]{8})([a-f0-9]{4})([a-f0-9]{4})([a-f0-9]{4})([a-f0-9]{12})(?:-[a-f0-9-]{36})?$/;

function resourceDecision(call: Authorized, visit?: PilotVisit, remaining?: PilotOutstanding,
  primary?: Authority, domainName?: CampusConfiguration['memberDomain'], registration?: Input<'registerTenant'>): boolean | 'REFUSE_IMPORT' {
  const { domain, authority: actor, operation, input } = call;
  if (!isServiceName(domain) || !Object.hasOwn(operations, operation) ||
    call.tenant !== tenant || call.campus !== campus || actor.tenant !== tenant || actor.campus !== campus) return false;
  const permission = operations[operation as OperationName].permission;
  if (permission !== domain + '.' + operation || !actor.permissions.includes(permission) ||
    !allowedIdentitySample(actor, operation, input, Date.now(), domainName ? registration ?? null : undefined)) return false;
  const employment = actor.role === 'employee' && (primary
    ? isDeepStrictEqual(primary, actor) && primary.permissions.includes(operations.getIdentitySession.permission)
    : matches(employeeBinding(actor.sessionId), actor));
  if (operation === 'requestAccessReview' || operation === 'getMyAccessReview') return employment;
  if (operation === 'listVerificationCases' || operation === 'decideVerification') {
    return matches(adminBinding('admin', actor.sessionId), actor);
  }
  if (operation === 'importEmployees') {
    if (actor.role !== 'tenant-admin' || actor.resource !== tenant || actor.shiftId ||
      !(primary ? isDeepStrictEqual(primary, actor) : matches(adminBinding('tenant', actor.sessionId), actor))) return false;
    const { source } = operations.importEmployees.input.parse(input);
    if (!importSourceAllowed(source, domainName)) return 'REFUSE_IMPORT';
  }
  if (operation === 'resolveImportRow') {
    const { resolution } = operations.resolveImportRow.input.parse(input);
    if (resolution.action === 'CORRECT' && !importRecipientAllowed(resolution.employee.workEmail, domainName)) return false;
  }
  // The original evaluator's employment controls entry into all practice portals.
  if ((operation === 'offboardEmployee' || operation === 'getEmployeeDeparture') &&
    input.id === 'employment-headrun') return false;
  if (operation === 'issueVoucher' && actor.role === 'tenant-admin' && actor.principal !== 'pilot-administrator' &&
    input.beneficiaryId === 'pilot-employee') return false;
  if (operation === 'requestIdentityPrivacy' &&
    operations.requestIdentityPrivacy.input.parse(input).request.kind === 'CORRECTION') return false;
  if (operation === 'createCampusEvent' && (typeof input.pricePaise !== 'number' || !approvedPrice(input.pricePaise))) return false;
  if (operation === 'openParkingSession' && !((actor.role === 'parking' && input.mode === 'SELF') ||
    (actor.role === 'valet' && input.mode === 'VALET'))) return false;
  if (operation === 'validateEventTicket' && (actor.role !== 'organiser' || actor.resource !== 'organiser-a' ||
    !(actor.shiftId === 'shift-organiser' || actor.shiftId && isDeepStrictEqual(primary, actor)) ||
    input.doorId !== eventEntrance(actor.shiftId))) return false;
  if (operation === 'issueCampusCredential' && input.medium !== 'ROTATING_QR' &&
    !(employment &&
      (input.medium === 'NFC' || input.medium === 'APPLE_WALLET' || input.medium === 'GOOGLE_WALLET'))) return false;
  if ((operation === 'createPaymentIntent' || operation === 'getPaymentBenefits') && actor.role === 'employee') {
    const payer = operations[operation].input.parse(input).sourceType;
    if (payer === 'EVENT') return employment;
    return actor.resource === ({ FOOD: 'outlet-a', BOOKING: 'tower-a',
      PARKING: 'parking-a', EV: 'parking-a' } as const)[payer];
  }
  if (operation === 'startPaymentAttempt' && input.method !== 'UPI' && input.method !== 'CARD' &&
    !(actor.role === 'employee' && actor.resource === 'outlet-a' && input.method === 'MEAL_CARD')) return false;
  if (actor.role === 'visitor') {
    if (remaining) {
      if (visit || actor.grantVersion !== remaining.version || actor.principal !== remaining.guestId) return false;
      if (operation === 'getItemClaim') return remaining.kind === 'CLAIM' && actor.resource === remaining.towerId &&
        input.id === remaining.resourceId;
      if (actor.resource !== remaining.resourceId) return false;
      if (operation === 'getOutstandingVisitService') return input.id === remaining.visitId &&
        input.memberId === remaining.memberId && input.kind === remaining.kind && input.resourceId === remaining.resourceId;
      if (operation === 'getFoodOrder') return remaining.kind === 'ORDER' && input.id === remaining.resourceId;
      if (operation === 'getValetPin') return remaining.kind === 'RETURN' && input.id === remaining.resourceId;
      if (operation === 'getParkingSession') return (remaining.kind === 'PARKING_PAYMENT' || remaining.kind === 'RETURN') &&
        input.id === remaining.resourceId;
      return remaining.kind === 'PARKING_PAYMENT' && domain === 'payments-and-finance' &&
        ['getPaymentIntent', 'getPaymentMethods', 'startPaymentAttempt', 'getFinanceOperation'].includes(operation);
    }
    if (!visit) return false;
    if (visit.parkingPayer && actor.resource === visit.parkingPayer.resourceId) {
      return actor.grantVersion === visit.parkingPayer.parkingVersion && domain === 'payments-and-finance' &&
        (operation === 'getFinanceOperation' || input.id === visit.parkingPayer.obligationId &&
          ['getPaymentIntent', 'getPaymentMethods', 'startPaymentAttempt'].includes(operation));
    }
    if (actor.grantVersion !== visit.version) return false;
    if (operation === 'getVisitorItinerary') return input.id === visit.visitId && input.memberId === visit.memberId;
    if (operation === 'getOutletMenu' || operation === 'quoteFoodCart') return input.id === 'outlet-a';
    if (operation === 'placeFoodOrder') return operations.placeFoodOrder.input.parse(input).fulfilment.mode === 'PICKUP';
    if (operation === 'createPaymentIntent') return input.sourceType === 'FOOD' &&
      !Object.hasOwn(input, 'voucherId') && !Object.hasOwn(input, 'pointsToSpend');
    if (operation === 'reportWorkplaceItem') return input.kind === 'LOST';
    if (operation === 'createItemClaim') return !!visit.matchedItemId && input.itemId === visit.matchedItemId;
  }
  return true;
}

export function allowed(...args: Parameters<typeof resourceDecision>) {
  return resourceDecision(...args) === true;
}

// A single isolated process owns both Fastify hops. The grant, delegation and
// workload nonce exist only for one validated attempt, never in browser state.
export function authorization(config: CampusConfiguration) {
  const requests = new AsyncLocalStorage<Attempt>();
  // In this single-process pilot the owner services verify each other under
  // database locks (e.g. orders and payments, reception and credentials).
  // Hold one queue slot across all phases, even while a timeout unwinds.
  const coupled = new Set<ServiceName>(['access-and-safety', 'visitors-and-parcels', 'mobility',
    'food-ordering', 'runner-delivery', 'payments-and-finance', 'events', 'bookings', 'workplace-services']);
  const lease = new AsyncLocalStorage<{ held: boolean }>();
  let next: Promise<void> = Promise.resolve();
  function serialize<T>(service: ServiceName, signal: AbortSignal, work: () => Promise<T>) {
    if (!coupled.has(service) || lease.getStore()?.held) return work();
    const result = next.then(async () => {
      signal.throwIfAborted();
      const current = { held: true };
      try { return await lease.run(current, work); }
      finally { current.held = false; }
    });
    next = result.then(() => undefined, () => undefined);
    return result;
  }
  let identity: IdentityFactor;
  let closed = false;
  let guestSource: (link: GuestLinkAssignment | undefined, assigned: FixtureContext['assigned'],
    sessionId: string) => Promise<PilotVisit | undefined>;
  let receptionSource: (actor: Authority, assigned: FixtureContext['assigned']) => Promise<readonly ReceptionVisit[]>;
  let parkingSource: (memberId: string, assigned: FixtureContext['assigned']) => Promise<PilotVisit | undefined>;
  let outstanding: (signal: AbortSignal, link?: GuestLinkAssignment) => Promise<readonly PilotOutstanding[]>;
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const from = Math.floor(Date.now() / 1000) * 1000;
  const until = from + 30 * 86_400_000;
  const key = { kid: randomBytes(16).toString('hex'), notBeforeMs: from, signUntilMs: until,
    verifyUntilMs: until + 60_000 };
  const issuer = 'headrun-pilot';
  const services = Object.fromEntries(serviceNames.map(service => [service, {
    origin: 'https://' + service + '.headrun.invalid', audience: 'headrun-pilot/' + service,
  }])) as DeploymentGatewayOptions['services'];

  function current(actor: Authority) {
    const frame = requests.getStore();
    return !!frame && !closed && !frame.signal.aborted && frame.session.expiresAtMs > Date.now() &&
      frame.grant.sessionExpiresAtMs > Date.now() && frame.grant.grantEndsAtMs! > Date.now() && isDeepStrictEqual(actor, frame.grant.authority);
  }

  const directoryScope = new AsyncLocalStorage<OwnerDirectory>();
  const owners = () => directoryScope.getStore() ?? requests.getStore()?.owners;
  const context: FixtureContext = {
    current,
    assigned(actor, permission) {
      if (actor.role === 'tenant-admin' && actor.principal !== 'pilot-administrator') {
        return requests.getStore()?.rows?.some(row => assignmentMatches(row.authority, actor, permission)) === true;
      }
      return (owners()?.assigned ?? assigned)(actor, permission);
    },
    employee(principal, resource) {
      const directory = owners();
      if (directory) return directory.employee(principal, resource);
      if (principal !== 'pilot-employee') return;
      const rows = employeeAssignments();
      return resource === undefined ? rows[0] : rows.find(row => row.resource === resource);
    },
    employees() {
      const frame = requests.getStore();
      const actor = frame?.call?.authority;
      if (!actor || !current(actor) || actor.resource !== 'parking-a' ||
        !['employee', 'parking', 'valet', 'tenant-admin'].includes(actor.role)) return [];
      // S08 reads the employee's own vehicle while reconciling an EV or parking payment.
      if (frame.call?.domain !== 'mobility' &&
        !(frame.call?.domain === 'payments-and-finance' && actor.role === 'employee')) return [];
      return frame.owners?.employees() ?? [];
    },
    duty(slotId) {
      // S03 clones the site's duties and rounds before every operation.
      // Personal reads use the reporter's entitlement alone. Expose no guard
      // roster so a concurrent shift change cannot invalidate that read.
      const call = requests.getStore()?.call;
      if (slotId === 'pilot-guard-gate-a' && call?.domain === 'access-and-safety' &&
        ['listIncidentAlerts', 'getIncident', 'listCampusAlerts', 'listMyCampusEntries'].includes(call.operation) &&
        (call.authority.role === 'employee' || call.authority.role === 'visitor') &&
        !call.authority.shiftId && current(call.authority)) return;
      const directory = owners();
      return directory ? directory.duty(slotId) : dutyAssignment(slotId);
    },
    dutyWindow: slotId => owners()?.dutyWindow(slotId),
    currentDuty(duty, permission) {
      const call = requests.getStore()?.call;
      return !!call && permission === call.domain + '.' + call.operation && current(call.authority) &&
        context.assigned(duty, permission) && matches({ ...duty, sessionId: call.authority.sessionId }, call.authority);
    },
    visitorAuthority() {
      const actor = requests.getStore()?.grant.authority;
      return actor?.role === 'visitor' && current(actor) ? structuredClone(actor) : undefined;
    },
    get visitor() { return requests.getStore()?.visit; },
    get receptionVisits() { return requests.getStore()?.receptionVisits; },
    get vehiclePasses() { return requests.getStore()?.vehiclePasses; },
    get remaining() { return requests.getStore()?.remaining; },
    get sessionExpiresAtMs() { return requests.getStore()?.grant.sessionExpiresAtMs; },
  };

  const gateFeed = bindGateFeed(context, () => requests.getStore()?.call);

  // A named employee and each named staff sign-in have their own S01
  // session. Re-resolve its exact grant on both hops and at owner commit.
  async function resolve(session: CampusSession, signal: AbortSignal, locked?: ServiceName, withOwners = false) {
    if (closed || signal.aborted || session.expiresAtMs <= Date.now() || config.memberDomain && !session.principal ||
      privileged(session) && (!session.mfaVerified || !config.admin)) return;
    const member = memberSession(session) || !!session.staff;
    const appointed = config.memberDomain && identity?.nominee ? tenantGrants(session, identity.nominee) : [];
    if (!member && !appointed.length && !linkedGuest(session) && !evaluatorSession(session)) return;
    if (await config.current(session, signal) !== true || signal.aborted) return;
    let rows: GrantRecord[] | undefined = appointed.length ? appointed : undefined;
    let takeDirectory: DirectoryRead | undefined;
    // S01 checks its own active binding under the repository lock. Entering
    // the S01 writer again during its transaction would deadlock.
    if (member) {
      if (config.memberDomain !== headrunDomain || !identity?.members || !session.principal) return;
      if (locked !== 'identity-and-tenancy') {
        if (withOwners && memberSession(session)) {
          const pair = await identity.members.currentWithDirectory(session, signal);
          if (!pair) return;
          rows = memberGrants(session, pair.record);
          takeDirectory = pair.takeDirectory;
        } else {
          const record = await identity.members.current(session.principal, session.sessionId, signal);
          rows = session.staff ? staffGrants(session, record) : memberGrants(session, record);
        }
        if (!rows.length) return;
      }
    } else if ((privileged(session) || session.portal === 'customer') && locked !== 'identity-and-tenancy' &&
      !await identity.current(session.portal, session.sessionId, signal, false, session.principal)) return;
    if (!closed && !signal.aborted && session.expiresAtMs > Date.now()) return { rows, takeDirectory };
  }

  async function live(frame: Attempt, signal: AbortSignal, locked?: ServiceName) {
    const snapshot = await resolve(frame.session, signal, locked, !!frame.owners);
    if (!snapshot) return false;
    if (snapshot.rows && !snapshot.rows.some(row => row.level === frame.grant.level &&
      isDeepStrictEqual(row.authority, frame.grant.authority))) return false;
    return !frame.owners || locked === 'identity-and-tenancy' || await frame.owners.current(signal, snapshot.takeDirectory);
  }

  async function directory(signal: AbortSignal, session?: CampusSession) {
    return ownerDirectory(config, identity?.members, signal, session);
  }

  async function select(session: CampusSession, signal: AbortSignal, grantId?: string) {
    if (selectsDuty(session) && !config.bindDuty) return { rows: [] };
    const snapshot = await resolve(session, signal, undefined, true);
    if (!snapshot) return { rows: [] };
    const owners = await ownerDirectory(config, identity?.members, signal, session, snapshot.takeDirectory);
    if (session.staff && !owners.staffCurrent(session.staff)) return { rows: [] };
    if (memberSession(session)) {
      const primary = snapshot.rows?.[0].authority;
      if (!primary || !owners.assigned(primary, operations.getIdentitySession.permission)) return { rows: [] };
    }
    let visit: PilotVisit | undefined;
    const initial = snapshot.rows ?? grants(session);
    const role = grantId && initial.find(row => row.authority.grantId === grantId)?.authority.role;
    if (session.portal === 'visitor' || role === 'reception') {
      const projection = await serialize('visitors-and-parcels', signal, () => directoryScope.run(owners, async () => {
        const source = await guestSource(session.guestLink, owners.assigned, session.sessionId);
        const active = source && await refreshVisitor(source, signal);
        if (active || session.portal !== 'visitor') return { active };
        const proofs = await outstanding(signal, session.guestLink);
        return { proofs: proofs.flatMap(proof => {
          const grants = remainingGrants(session, proof);
          return grants.length ? [{ proof, grants }] : [];
        }) };
      }));
      if (!await resolve(session, signal) || !await owners.current(signal)) return { rows: [] };
      if (projection.proofs) return { rows: projection.proofs.flatMap(item => item.grants), owners,
        outstanding: projection.proofs };
      visit = projection.active;
    }
    return { rows: snapshot.rows ?? grants(session, visit), visit, owners };
  }

  async function prepareReception(actor: Authority, operation: OperationName) {
    const frame = requests.getStore();
    const gate = process.env.NODE_ENV === 'test' && process.env.RMZ_E2E_FIXTURES === '1' &&
      actor.role === 'guard' && actor.resource === 'gate-a' && actor.permissions.includes(operations.resolveVisitorScan.permission);
    if (!frame || !receptionSource || (!gate && actor.role !== 'reception') || !current(actor) ||
      !['validateCampusPass', 'resolveVisitorScan', 'checkInVisitor', 'checkOutVisitor', 'admitPreapprovedVehicle'].includes(operation)) return;
    if (gate) {
      if (operation !== 'checkInVisitor') frame.vehiclePasses = await context.readVehiclePasses?.(actor);
      if (operation === 'admitPreapprovedVehicle') return;
      const daily = await guestSource(undefined, context.assigned, frame.session.sessionId);
      frame.visit = daily && await refreshVisitor(daily, frame.signal);
    }
    frame.receptionVisits = await receptionSource(actor, context.assigned);
    if (gate && operation === 'validateCampusPass' && frame.call) await gateFeed?.scan(actor, frame.call);
  }

  // Only a validated call with a bound duty may consult S05. Resolve the
  // selected member before S04 takes its lock, then recheck on every hop.
  async function prepareParking(actor: Authority, signal: AbortSignal) {
    const frame = requests.getStore();
    const observation = parkingEntry(frame?.call);
    if (!observation) return true;
    if (!frame?.call || !current(actor) || !context.currentDuty?.(actor, frame.call.domain + '.' + frame.call.operation) ||
      !await live(frame, signal)) return false;
    const memberId = memberObservation.exec(observation)?.slice(1).join('-');
    if (memberId) {
      if (!config.memberDomain) return false;
      const visit = await parkingSource(memberId, context.assigned);
      if (!visit?.guestId || visit.memberId !== memberId || !visit.services.includes('PARKING')) return false;
      frame.visit = visit;
    } else {
      const hostCar = process.env.NODE_ENV === 'test' && process.env.RMZ_E2E_FIXTURES === '1' &&
        /^entry-guest-host(?:-[a-f0-9-]{36})?$/.test(observation);
      if (!hostCar && !/^entry-guest(?:-late)?(?:-[a-f0-9-]{36})?$/.test(observation)) return false;
      const source = await guestSource(undefined, context.assigned, frame.session.sessionId);
      const visit = source && await refreshVisitor(source, signal);
      if (!visit || visit.guestId || !visit.services.includes('PARKING')) return false;
      frame.visit = visit;
    }
    return true;
  }

  // The context response lists eligible assignments. Only a validated
  // operation (or lookup) may lock the choice in the session writer.
  async function bindDuty(actor: Authority, signal: AbortSignal) {
    const frame = requests.getStore();
    if (!frame || !current(actor) || signal.aborted) return false;
    if (!selectsDuty(frame.session)) return true;
    if (!actor.shiftId || !context.assigned(actor) || !config.bindDuty) return false;
    return await config.bindDuty(frame.session, actor.grantId, signal) === true &&
      current(actor) && !signal.aborted;
  }

  async function verify(actor: Authority, permission: string, signal?: AbortSignal, locked?: ServiceName) {
    const frame = requests.getStore();
    if (!frame || !current(actor) || !actor.permissions.includes(permission)) return false;
    const budget = signal ? AbortSignal.any([signal, frame.signal]) : frame.signal;
    if (!await live(frame, budget, locked)) return false;
    // On a linked scan, S03/S05 must still see the same browser issuance
    // under their own lock. This reader only checks the distinct host writer.
    if (frame.receptionVisits && (locked === 'access-and-safety' || locked === 'visitors-and-parcels') &&
      !await receptionCurrent(frame.receptionVisits)) return false;
    if (actor.role === 'visitor') {
      if (frame.remaining) {
        // The owner already holds its repository lock during dispatch.
        // Re-reading that same owner here would deadlock.
        const proof = frame.remaining;
        if (frame.visit || !locked && !await serialize('visitors-and-parcels', budget,
          () => outstandingCurrent(proof, budget))) return false;
      } else if (!frame.visit || locked !== 'visitors-and-parcels' && !await visitorCurrent(frame.visit, budget)) return false;
    } else if (parkingEntry(frame.call) && (!frame.visit || !await visitorCurrent(frame.visit, budget))) return false;
    if (gateFeed && frame.call && locked === 'access-and-safety' &&
      permission === operations.issueCampusCredential.permission && !await gateFeed.ready(frame.call)) return false;
    return current(actor) && !budget.aborted;
  }

  function realm(audience: string) {
    return {
      issue: createTokenIssuer({ issuer, audience, key: { ...key, privateKey }, ttlSeconds: 30 }),
      verify: createAuthorizer({
        issuer, audience, keys: [{ ...key, publicKey }], timeoutMs: 3_000,
        async writer(binding, signal) {
          const frame = requests.getStore();
          if (!frame || !matches(binding, frame.grant.authority) || !await live(frame, signal)) return null;
          return current(frame.grant.authority) ? frame.grant : null;
        },
      }),
    };
  }
  const edge = realm('headrun-pilot/edge');
  const peers = new Map(serviceNames.map(name => [name, realm(services[name].audience)]));

  // Both hops may route an exact, authenticated import refusal to S01.
  // Its independent policy check precedes any batch write and records the
  // decision under the original command key. No other denial is dispatched.
  function dispatchable(frame: Attempt, call: Authorized) {
    const decision = resourceDecision(call, frame.visit, frame.remaining, frame.rows?.[0]?.authority,
      config.memberDomain, identity?.nominee?.registration);
    if (decision !== 'REFUSE_IMPORT') return decision;
    const actor = call.authority;
    return !!call.operationId && frame.session.portal === 'tenant' && frame.session.mfaVerified &&
      frame.grant.level === 3 && frame.grant.mfaVerified &&
      (matches(adminBinding('tenant', actor.sessionId), actor) ||
        !!identity?.nominee && matches(adminBinding('tenant', actor.sessionId, identity.nominee), actor));
  }

  const gateway: Omit<DeploymentGatewayOptions, 'transport'> = {
    services, verify: edge.verify,
    async authorizeResource(call, signal) {
      const frame = requests.getStore();
      if (!frame || frame.call || !dispatchable(frame, call) ||
        !await verify(call.authority, call.domain + '.' + call.operation, signal) ||
        !await bindDuty(call.authority, signal)) return false;
      frame.call = call;
      return true;
    },
    async workloadToken(target, signal) {
      const frame = requests.getStore();
      if (signal.aborted || !frame?.call || frame.workload || frame.call.domain !== target.service ||
        services[target.service].origin !== target.origin || services[target.service].audience !== target.audience) {
        throw new Error('Invalid pilot workload');
      }
      return frame.workload = randomBytes(32).toString('hex');
    },
    async exchangeActor({ authority, target, subjectToken, permission, operation, correlationId, operationId }, signal) {
      const frame = requests.getStore();
      if (!frame?.call || !frame.workload || frame.proof || target.service !== frame.call.domain ||
        target.audience !== services[target.service].audience || frame.call.operation !== operation ||
        frame.call.operationId !== operationId || frame.call.correlationId !== correlationId ||
        permission !== target.service + '.' + operation || !current(authority) ||
        !isDeepStrictEqual(authority, await edge.verify(subjectToken, { tenant, campus, permission, signal }))) {
        throw new Error('Invalid pilot delegation');
      }
      return frame.proof = peers.get(target.service)!.issue(frame.grant);
    },
  };

  function adapters(service: ServiceName) {
    return {
      async authenticateCaller(token: string, audience: string, signal: AbortSignal) {
        const frame = requests.getStore();
        if (!frame || signal.aborted || audience !== service || frame.call?.domain !== service ||
          !frame.workload || token !== frame.workload) return null;
        frame.workload = undefined;
        return 'pilot-gateway';
      },
      verifyDelegation: peers.get(service)!.verify,
      async authorizeResource(call: GatewayCall & { caller: string }, actor: Authority, signal: AbortSignal) {
        const frame = requests.getStore();
        const prior = frame?.call;
        if (!frame || !prior || call.caller !== 'pilot-gateway' || call.domain !== service ||
          prior.operation !== call.operation || prior.domain !== service || prior.correlationId !== call.correlationId ||
          prior.operationId !== call.operationId || !isDeepStrictEqual(prior.input, call.input) ||
          !dispatchable(frame, { ...call, authority: actor })) return false;
        return verify(actor, call.domain + '.' + call.operation, signal);
      },
      async verify(actor: Authority, permission: string) {
        const call = requests.getStore()?.call;
        return call?.domain === service && permission === service + '.' + call.operation &&
          await verify(actor, permission, undefined, service);
      },
      async ready(signal: AbortSignal) { return !closed && !signal.aborted; },
    };
  }

  return {
    context, gateway, adapters, select, requests, serialize, issue: edge.issue, verify, bindDuty,
    prepareReception, prepareParking, directory, directoryScope,
    init(factor: IdentityFactor, source: typeof guestSource, remaining: typeof outstanding,
      reception: typeof receptionSource, parking: typeof parkingSource) {
      receptionSource = reception;
      parkingSource = parking;
      identity = factor;
      guestSource = source;
      outstanding = remaining;
    },
    stop() { closed = true; },
  };
}
export type Security = ReturnType<typeof authorization>;
