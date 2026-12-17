import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { operations, type Authority } from '@rmz/contracts';
import type { CampusOptions, CampusPersistence, FixtureContext } from '../../runtime/types.ts';
import { visitorAdapters } from '../../visits/index.ts';
import { eventEntrance, twoEntrances } from '../commerce/catalogue.ts';
import { gateFeed } from './reader.ts';
import { assignment, atPilot, employeeGrant, iso, scopedDuty, site } from './site.ts';

const guard = assignment('guard', 'gate-a', 'shift-guard');
const credentials = operations.issueCampusCredential.permission;
const gate = { readerId: guard.resource, principal: 'pilot-gate-reader', purpose: 'GATE', status: 'LIVE' } as const;
const readerExercises = process.env.NODE_ENV === 'test' && process.env.RMZ_E2E_FIXTURES === '1';
// Opaque sample provider references, independent of the employee-visible
// permit ID. No public pilot or deployed reader recognises these symbols.
const simulatedDrivers = new Map([
  ['pilot-864efe87-1e34-41b0-a3e8-b4329283465a', 'cab-003'],
  ['pilot-fce03181-bd96-4af1-8e0a-e132821b1e18', 'courier-004'],
  ['pilot-a4e94e39-d40a-42c2-bede-878bddb8dd91', 'courier-005'],
]);
const parkingReader = { readerId: 'parking-a', principal: 'pilot-parking-reader', purpose: 'PARKING', status: 'LIVE' } as const;
const reception = { readerId: 'desk-a', principal: 'pilot-desk-reader', purpose: 'RECEPTION', status: 'LIVE' } as const;
const eventReaders = [
  { readerId: 'door-a', principal: 'pilot-event-reader', purpose: 'EVENT', status: 'LIVE' } as const,
  ...(twoEntrances ? [{ readerId: 'door-b', principal: 'pilot-event-reader-b', purpose: 'EVENT', status: 'LIVE' } as const] : []),
];
const readers = [gate, reception, ...(readerExercises ? [parkingReader] : []), ...eventReaders];

function guardAssignment(context: FixtureContext) {
  const actor = scopedDuty(context, guard);
  if (!actor?.shiftId || !context.assigned(actor, operations.listIncidentAlerts.permission)) return;
  const { principal, shiftId } = actor;
  // A checkpoint that was recorded by an earlier operator stays attributed
  // to their own round. S03 persists both the duty and the proof by ID.
  const tester = shiftId === guard.shiftId && principal === guard.principal;
  const roundId = tester ? 'patrol-a' : 'patrol-' + shiftId;
  return {
    duty: { principal, shiftId, dutyId: 'duty-a', zoneId: 'north-a' },
    roundId, proofPrefix: tester ? 'pilot-' : roundId + '-',
  };
}

export function access(context: FixtureContext): CampusOptions['access-and-safety'] {
  const { current, assigned } = context;
  const start = Date.now();
  const gateReader: Authority = {
    ...assignment('access-reader', guard.resource), principal: gate.principal, sessionId: randomUUID(),
    permissions: [operations.confirmCampusPassage.permission],
  };
  const active = (actor: Authority, operation: string) => atPilot(actor)
    && (current(actor) || (operation === 'confirmCampusPassage' && isDeepStrictEqual(actor, gateReader)))
    && actor.permissions.includes('access-and-safety.' + operation);
  return {
    // The platform snapshots top-level options at startup. S03 clones each
    // site inside the transaction, after the request has a verified roster.
    sites: [{
      ...site, teamId: guard.resource, locationMaxAgeMs: 120_000, escalationMs: 60_000,
      readers,
      get duties() {
        const roster = guardAssignment(context);
        return roster ? [roster.duty] : [];
      },
      get rounds() {
        const roster = guardAssignment(context);
        const window = roster && context.dutyWindow?.(guard.grantId);
        return roster ? [{
          roundId: roster.roundId, dutyId: roster.duty.dutyId, checkpointIds: ['north-a', 'lobby-a'],
          startsAt: iso(window?.startsAtMs ?? start), dueAt: iso(window?.endsAtMs ?? start + 8 * 3_600_000),
        }] : [];
      },
    }],
    active,
    onDuty: (scope, duty) => atPilot(scope) && isDeepStrictEqual(duty, guardAssignment(context)?.duty),
    entitlement(actor) {
      if (!atPilot(actor) || !current(actor)) return;
      if (actor.role === 'visitor') return visitorAdapters(context.visitor).entitlement(actor);
      const employee = employeeGrant(context, actor.principal, undefined, credentials);
      if (!employee || actor.role !== employee.role || actor.resource !== employee.resource
        || actor.grantId !== employee.grantId || actor.grantVersion !== employee.grantVersion) return;
      return {
        ...site, holder: employee.principal, kind: 'EMPLOYEE', entitlementId: employee.grantId,
        employmentId: employee.resource, version: employee.grantVersion, expiresAt: iso(Date.now() + 120_000),
      };
    },
    eligible(subject, reader) {
      if (!atPilot(subject) || Date.parse(subject.expiresAt) <= Date.now()) return false;
      if (subject.kind === 'CAB' || subject.kind === 'COURIER') {
        return readerExercises && isDeepStrictEqual(reader, gate) &&
          !!context.vehiclePasses?.some(eligible => isDeepStrictEqual(eligible, subject));
      }
      if (subject.kind === 'VISITOR') {
        return (!reader || reader.purpose === 'RECEPTION' || readerExercises && isDeepStrictEqual(reader, gate)) &&
          visitorAdapters(context.visitor, context.receptionVisits).eligible(subject, reader);
      }
      if (subject.kind !== 'EMPLOYEE' || (reader && !readers.some(row => isDeepStrictEqual(row, reader)))) return false;
      const employee = employeeGrant(context, subject.holder, undefined, credentials);
      return !!employee
        && subject.employmentId === employee.resource && subject.entitlementId === employee.grantId
        && subject.version === employee.grantVersion;
    },
    provision(actor, subject, request) {
      // Alternate employee media are one-use pilot references only. No wallet
      // provisioning or device radio access is attempted by this adapter.
      if (!active(actor, 'issueCampusCredential') || (request.medium !== 'ROTATING_QR' && subject.kind !== 'EMPLOYEE')) {
        throw new Error('Unsupported pilot credential');
      }
      const expires = Math.min(Date.now() + 90_000, Date.parse(subject.expiresAt),
        context.sessionExpiresAtMs ?? Infinity);
      const record = { credentialId: randomUUID(), presentationRef: 'pilot-' + randomUUID(), expiresAt: iso(expires) };
      if (readerExercises) {
        const feed = gateFeed(context);
        if (!feed) throw new Error('Missing test reader');
        feed.provision(actor, subject, request, record);
      }
      return record;
    },
    verifyScan: (actor, input) => active(actor, 'validateCampusPass') && actor.resource === input.readerId
      && input.presentationRef.startsWith('pilot-')
      && ((actor.role === 'guard' && actor.resource === guard.resource &&
          (!readerExercises || simulatedDrivers.has(input.presentationRef) || gateFeed(context)?.approved(actor, input) === true))
        || (readerExercises && actor.role === 'parking' && actor.resource === parkingReader.readerId)
        || (actor.role === 'reception' && actor.resource === 'desk-a')),
    verifyCheckpoint(actor, input) {
      const roster = guardAssignment(context);
      return !!roster && active(actor, 'recordPatrolCheckpoint') && actor.role === guard.role
        && actor.principal === roster.duty.principal && actor.shiftId === roster.duty.shiftId && actor.resource === guard.resource
        && input.roundId === roster.roundId && input.proofId === roster.proofPrefix + input.checkpointId;
    },
    // Explicit pilot turnstile simulation, separate from a positive gate scan.
    // The reader offers no public grant or authority to a guard or employee.
    passageReader(actor) {
      const duty = guardAssignment(context)?.duty;
      if (duty && active(actor, 'confirmCampusPassage') && actor.role === guard.role && actor.resource === guard.resource
        && actor.principal === duty.principal && actor.shiftId === duty.shiftId
        && assigned(actor, operations.confirmCampusPassage.permission)) return gateReader;
    },
    passage(actor, { id, passageId }) {
      if (!isDeepStrictEqual(actor, gateReader)) return;
      const direction = passageId === 'pilot-in-' + id ? 'IN' : passageId === 'pilot-out-' + id ? 'OUT' : undefined;
      if (direction) return { direction, occurredAt: iso(Date.now()) };
    },
    vehiclePresentation(actor, scan) {
      if (!readerExercises || scan.readerId !== gate.readerId || actor.role !== guard.role ||
        actor.resource !== gate.readerId || !active(actor, 'validateCampusPass')) return;
      const holder = simulatedDrivers.get(scan.presentationRef);
      const matches = context.vehiclePasses?.filter(subject => subject.holder === holder);
      if (holder && matches?.length === 1) return matches[0];
    },
    campaign: () => undefined, successor: () => false,
  };
}

type ReaderOptions = Pick<CampusOptions, 'access-and-safety'>;
type ReaderStore = Pick<CampusPersistence, 'access-and-safety'>;
// Load the reader in the same ESM graph as the runtime service registry.
// Otherwise a scoped refusal crosses two tsx ServiceError classes and can
// turn an expired scan into an ambiguous collection result.
const accessModule = () => import('../../../../services/access-and-safety/src/index.ts');

// No pass identity is returned to the browser. Revalidate the parking
// operator, proof lifetime and employee grant on each private S04 lookup.
export function parkingValidation(options: ReaderOptions, persistence: ReaderStore, context: FixtureContext) {
  const permission = 'access-and-safety.verifyParkingPass';
  const worker: Authority = {
    ...assignment('mobility-worker', parkingReader.readerId), sessionId: randomUUID(), permissions: [permission],
  };
  const policy = options['access-and-safety'];
  return async (actor: Authority, validationId: string) => {
    const current = () => readerExercises && atPilot(actor) && actor.role === 'parking' &&
      actor.resource === worker.resource && context.current(actor) &&
      context.assigned(actor, operations.validateCampusPass.permission) && policy.active(actor, 'validateCampusPass');
    if (!current()) return;
    const { createPostgresService } = await accessModule();
    const reader = createPostgresService(policy, {
      ...persistence['access-and-safety'],
      verify: (candidate, action) => action === permission && isDeepStrictEqual(candidate, worker) && current(),
    });
    return reader.run(worker, permission, service => service.verifyParkingPass({
      ...site, authority: actor, validationId,
    }));
  };
}

/** S05 checks a previously consumed S03 employee scan, not a caller-supplied identity. */
export function recipientValidation(options: ReaderOptions, persistence: ReaderStore):
NonNullable<CampusOptions['visitors-and-parcels']['verifyRecipient']> {
  const permission = 'access-and-safety.verifyParcelRecipient';
  const worker: Authority = {
    ...assignment('visitor-worker', 'desk-a'), sessionId: randomUUID(), permissions: [permission],
  };
  const policy = options['access-and-safety'];
  return async request => {
    const { authority: operator, parcelId, recipientId, locationId, recipientProofId: validationId } = request;
    if (!atPilot(request) || operator.role !== 'reception' || operator.resource !== worker.resource
      || request.resource !== worker.resource || locationId !== worker.resource
      || !policy.active?.(operator, 'validateCampusPass')) return false;
    const { createPostgresService } = await accessModule();
    const reader = createPostgresService(policy, {
      ...persistence['access-and-safety'],
      verify: (actor, action) => action === permission && isDeepStrictEqual(actor, worker)
        && policy.active?.(operator, 'validateCampusPass') === true,
    });
    return reader.run(worker, permission, service => service.verifyParcelRecipient({
      ...site, authority: operator, validationId, parcelId, recipientId, locationId,
    }));
  };
}

/** S12 has already checked the event window, organiser and door. A separate,
 * private S03 reader consumes a live employee presentation once for that scan. */
export function eventValidation(options: ReaderOptions, persistence: ReaderStore, context: FixtureContext):
NonNullable<CampusOptions['events']['verifyPass']> {
  const permission = operations.validateCampusPass.permission;
  const policy = options['access-and-safety'];
  return async (operator, input, operationId) => {
    const { doorId, eventId, presentationRef } = input;
    const eventReader = eventReaders.find(row => row.readerId === doorId);
    const current = () => context.currentDuty?.(operator, operations.validateEventTicket.permission) === true;
    if (!atPilot(operator) || operator.role !== 'organiser' || operator.resource !== 'organiser-a'
      || !operator.shiftId || !eventReader || doorId !== eventEntrance(operator.shiftId) || !current()) return;
    const scanId = createHash('sha256').update(JSON.stringify([operator.grantId, operator.grantVersion,
      operator.shiftId, eventId, doorId, operationId])).digest('hex');
    const reader: Authority = {
      ...assignment('access-reader', doorId), principal: eventReader.principal, sessionId: 'event-' + scanId,
      permissions: [permission],
    };
    const bound = (actor: Authority) => isDeepStrictEqual(actor, reader) && current();
    const { createPostgresService } = await accessModule();
    // The public scan receipt deliberately omits identity. S03 revalidates
    // the stored subject on new scans and replays, inside this one request.
    let personId: string | undefined;
    const service = createPostgresService({
      ...policy,
      active: (actor, operation) => operation === 'validateCampusPass' && bound(actor),
      verifyScan: (actor, request) => bound(actor) && request.readerId === doorId
        && request.scanId === scanId && request.presentationRef === presentationRef,
      eligible(subject, at) {
        if (subject.kind !== 'EMPLOYEE' || !isDeepStrictEqual(at, eventReader) ||
          !policy.eligible?.(subject, at) || (personId && personId !== subject.holder)) return false;
        personId = subject.holder;
        return true;
      },
    }, { ...persistence['access-and-safety'], verify: (actor, action) => action === permission && bound(actor) });
    const validation = operations.validateCampusPass.output.parse(await service.dispatch({
      ...site, authority: reader, domain: 'access-and-safety', operation: 'validateCampusPass',
      input: { readerId: doorId, presentationRef, scanId }, correlationId: randomUUID(), operationId: scanId,
    }));
    if (!personId || validation.purpose !== 'EVENT' || validation.kind !== 'EMPLOYEE' || !current()) return;
    return { ...site, doorId, eventId, personId, validation };
  };
}

// S05 asks S03 about one validation by the very same authenticated operator.
// No browser route, reader actuation or general-purpose service authority.
export function visitorValidation(
  options: Pick<CampusOptions, 'access-and-safety'>,
  persistence: Pick<CampusPersistence, 'access-and-safety'>,
): CampusOptions['visitors-and-parcels']['resolveVisitorValidation'] {
  const permission = 'access-and-safety.resolveVisitorValidation';
  const policy = options['access-and-safety'];
  return async request => {
    const { authority: operator } = request;
    const eligible = operator.role === 'reception' && operator.resource === reception.readerId ||
      readerExercises && operator.role === 'guard' && operator.resource === gate.readerId;
    if (!atPilot(request) || !eligible || !policy.active(operator, 'validateCampusPass')) return;
    const worker: Authority = {
      ...assignment('visitor-worker', operator.resource), sessionId: randomUUID(), permissions: [permission],
    };
    const { createPostgresService } = await accessModule();
    const reader = createPostgresService(policy, {
      ...persistence['access-and-safety'],
      verify: (actor, action) => action === permission && isDeepStrictEqual(actor, worker)
        && policy.active(operator, 'validateCampusPass'),
    });
    return reader.run(worker, permission, service => service.resolveVisitorValidation(request));
  };
}
