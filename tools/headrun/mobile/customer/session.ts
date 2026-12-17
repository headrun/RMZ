import { ApiError, type ApiClient } from '@rmz/api-clients';
import { operations, type Authority, type OperationName, type Output } from '@rmz/contracts';
import {
  openEmployee, type Binding, type EmployeeOptions, type Pending, type ResourceBinding,
} from '@rmz/employee-journeys';
import { createQuerySession, type QueryName } from '@rmz/query-hooks';

import type { PilotSession } from '../../client';
import { journalTtlMs } from '../../client/recovery';
import { photoPortal } from '../../media/contracts';

export type Credential = Output<'issueCampusCredential'>;
type CustomerSession = Pick<PilotSession, 'portal' | 'authorities' | 'sessionId' | 'expiresAt' | 'member' |
  'signal' | 'createClient' | 'journal' | 'issueGuestLink'> & { readonly newId?: () => string };
type RepairPhotos = Pick<typeof import('../../media/client'), 'chooseRepairPhoto' | 'readRepairPhoto'>;

/** In-memory presentation only. Expiry, dismissal and scope loss revoke this view. */
function passPresenter() {
  let credential: Credential | null = null;
  const listeners = new Set<() => void>();
  function set(next: Credential | null) {
    credential = next;
    for (const notify of listeners) notify();
  }
  return {
    snapshot: () => credential,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
    async display(next: Credential, signal: AbortSignal) {
      if (!signal.aborted && Date.parse(next.expiresAt) > Date.now()) set(next);
    },
    clear() { set(null); },
  };
}

const unavailable = () => new ApiError('FORBIDDEN', 'local');
type Store = ReturnType<PilotSession['journal']>;

function observe(session: CustomerSession, authority: Authority, reads: readonly QueryName[]) {
  const api = session.createClient(authority);
  const permitted = new Set<OperationName>(reads);
  const observer: ApiClient = {
    ...api,
    async call(operation, input, options) {
      if (!permitted.has(operation) || !authority.permissions.includes(operations[operation].permission)) {
        throw unavailable();
      }
      return api.call(operation, input, options);
    },
  };
  return createQuerySession(authority, observer);
}

/** Preserve only the operation and opaque ID in the pilot's encrypted journal. */
function commandJournal(session: CustomerSession, bindings: readonly Binding[]) {
  const stores = new Map<string, Store>();
  function forBinding({ authority, api }: Binding) {
    if (session.signal.aborted || !api.matches(authority)) throw unavailable();
    const id = authority.grantId;
    let request = stores.get(id);
    if (!request) {
      request = session.journal(authority, api);
      stores.set(id, request);
      void request.catch(() => { stores.delete(id); });
    }
    return request;
  }
  function forReference(ref: Pending) {
    const target = bindings.find(({ authority: actor }) => actor.grantId === ref.grantId &&
      actor.resource === ref.resource && actor.campus === ref.campus &&
      actor.tenant === ref.tenant && actor.principal === ref.principal);
    if (!target || session.signal.aborted) throw unavailable();
    return forBinding(target);
  }
  return {
    adapter: {
      ttlMs: journalTtlMs,
      async reserve(ref: Pending) {
        const journal = await forReference(ref);
        if (await journal.pending()) throw new ApiError('UNKNOWN_OUTCOME', 'journal');
        await journal.reserve(ref.operationId, ref.operation);
        return true;
      },
      async settle(ref: Pending) {
        const journal = await forReference(ref);
        await journal.acknowledge(ref.operationId);
      },
    },
    // The sealed journal supplies the original operation ID, even after a reload.
    // Rebuild the rest only from the current, verified employment grant.
    async pendingAccessReview(binding: Binding): Promise<Pending | undefined> {
      const entry = await (await forBinding(binding)).pending();
      if (session.signal.aborted || !binding.api.matches(binding.authority)) throw unavailable();
      if (entry?.operation !== 'requestAccessReview') return;
      const { principal, tenant, campus, resource, grantId } = binding.authority;
      return Object.freeze({
        principal, tenant, campus, resource, grantId, businessId: grantId, status: 'PENDING',
        operation: entry.operation, operationId: entry.id, createdAt: entry.createdAt, expiresAt: entry.expiresAt,
      });
    },
    // Read under the currently verified grant. Never replay a submission.
    async review() {
      const statuses = await Promise.all(bindings.map(async binding => {
        const journal = await forBinding(binding);
        const result = await journal.pending();
        if (!result) return;
        return { operation: result.operation, status: await journal.review() };
      }));
      if (session.signal.aborted) throw unavailable();
      return statuses.filter(value => value !== undefined);
    },
  };
}

// The host supplies one grant for each area. A capability selects the binding,
// never a route, account label or fixture ID. The identity service separately
// verifies every grant ID, resource, version and validity window in openEmployee.
function customerGrants(session: CustomerSession) {
  const { authorities } = session;
  function unique(operation: QueryName) {
    const matches = authorities.filter(actor => actor.permissions.includes(operations[operation].permission));
    if (matches.length !== 1) throw unavailable();
    return matches[0];
  }
  const selected = {
    employment: unique('getIdentitySession'), tower: unique('listServiceRequests'), desk: unique('listParcels'),
    gate: unique('listVehiclePreapprovals'), campus: unique('listShuttleTimetables'),
    outlet: unique('listCampusOutlets'), parking: unique('listParkingSessions'),
  };
  const primary = selected.employment;
  const grants = Object.values(selected);
  if (session.portal !== 'customer' || session.signal.aborted || !(Date.parse(session.expiresAt) > Date.now()) ||
      grants.length !== authorities.length || new Set(grants.map(row => row.grantId)).size !== grants.length ||
      new Set(grants.map(row => row.resource)).size !== grants.length || selected.campus.resource !== primary.campus ||
      grants.some(actor => actor.principal !== primary.principal || actor.role !== 'employee' || !actor.grantVersion ||
        actor.tenant !== 'headrun' || actor.campus !== 'headrun-pilot' || actor.shiftId ||
        actor.sessionId !== session.sessionId)) throw unavailable();
  return selected;
}

export async function bindCustomer(session: CustomerSession, locked: () => void, photos?: RepairPhotos) {
  const grants = customerGrants(session);
  const primary = grants.employment;
  const identity = { authority: primary, api: session.createClient(primary) };
  const bindings = [identity];
  function resource(authority: Authority): ResourceBinding {
    const binding = {
      authority, api: session.createClient(authority),
      employmentId: identity.authority.resource, parentGrantId: identity.authority.grantId,
    };
    bindings.push(binding);
    return binding;
  }

  const tower = resource(grants.tower);
  const desk = resource(grants.desk);
  const gate = resource(grants.gate);
  const campus = resource(grants.campus);
  const outlet = resource(grants.outlet);
  const parking = resource(grants.parking);
  const resources = Object.freeze({
    employment: primary.resource, tower: grants.tower.resource, desk: grants.desk.resource, gate: grants.gate.resource,
    campus: grants.campus.resource, outlet: grants.outlet.resource, parking: grants.parking.resource,
  });
  const newId = session.newId ?? (() => globalThis.crypto.randomUUID());
  const journal = commandJournal(session, bindings);
  const pass = passPresenter();
  // Only the employee controller has access to the command clients.
  const observer = observe(session, primary, ['getHome', 'getIncident', 'listCampusAlerts', 'listMyCampusEntries']);
  const outletObserver = observe(session, outlet.authority, ['getFoodOrder', 'getDeliveryProgress']);
  const mobilityObserver = observe(session, parking.authority, ['getParkingSession', 'listParkingSessions']);
  const towerObserver = observe(session, tower.authority, ['getServiceRequest', 'listExpectedVisitors']);
  const campusObserver = observe(session, campus.authority, ['listShuttleTimetables']);
  const options: EmployeeOptions = {
    identity, newId,
    domains: {
      'workplace-services': tower, bookings: tower, mobility: parking,
      'visitors-and-parcels': tower, 'food-ordering': outlet,
    },
    actions: {
      listParcels: desk, decideParcelRelease: desk,
      requestParcelPickupCode: desk, getParcelPickupCode: desk,
      listVehiclePreapprovals: gate, preapproveVehicleVisit: gate, revokeVehiclePreapproval: gate,
      listShuttleTimetables: campus, getDeliveryProgress: outlet,
    },
    foundDesk: desk,
    payers: {
      FOOD: outlet, BOOKING: tower, EV: parking, PARKING: parking,
      EVENT: { ...identity, employmentId: primary.resource, parentGrantId: primary.grantId },
    },
    // This host settles simulated attempts on the server. Never follow a
    // checkout handle or pass it to a device. The SDK verifies status by ID.
    async checkout(_attempt, signal) { signal.throwIfAborted(); },
    journal: journal.adapter, pass, signal: session.signal,
    staffedHelp: 'For a real emergency, contact local emergency services or campus security directly.',
    async onLock() {
      observer.close();
      outletObserver.close();
      mobilityObserver.close();
      towerObserver.close();
      campusObserver.close();
      pass.clear();
      locked();
    },
  };
  const employee = await openEmployee(options);
  if (session.signal.aborted || employee.signal.aborted || !(Date.parse(session.expiresAt) > Date.now())) {
    await employee.close();
    throw unavailable();
  }
  // The grant permits a request. Only issuance can establish a usable credential.
  const canRequestPass = primary.permissions.includes(operations.issueCampusCredential.permission);
  const canReview = (['getMyAccessReview', 'requestAccessReview', 'getIdentityOperation'] as const)
    .every(operation => primary.permissions.includes(operations[operation].permission));
  const issueGuestLink = session.member && session.issueGuestLink &&
    tower.authority.permissions.includes(operations.listExpectedVisitors.permission)
    ? session.issueGuestLink.bind(session, tower.authority) : undefined;
  const parcelRecipientId = session.member && desk.authority.resource === 'desk-a' &&
    desk.authority.permissions.includes(operations.listParcels.permission) ? primary.principal : undefined;
  // The picker must start synchronously from the user's gesture. Both the
  // form and the verified session can cancel the selection or its readback.
  const media = photos && photoPortal(tower.authority) === 'customer' ? photos : undefined;
  const chooseRepairPhoto = media && tower.authority.permissions.includes(operations.createServiceRequest.permission)
    ? (target: { requestRef: string }, signal: AbortSignal) =>
      media.chooseRepairPhoto(tower.authority, target, AbortSignal.any([employee.signal, signal]))
    : undefined;
  const readRepairPhoto = media && ((id: string, reference: string, signal: AbortSignal) =>
    media.readRepairPhoto(tower.authority, id, reference, AbortSignal.any([employee.signal, signal])));
  return {
    employee, observer, outletObserver, mobilityObserver, towerObserver, campusObserver, resources, newId, member: session.member, canReview,
    issueGuestLink, parcelRecipientId, chooseRepairPhoto, readRepairPhoto,
    pass, canRequestPass, review: journal.review, expiresAt: session.expiresAt,
    async readAccessReview() {
      if (!canReview) throw unavailable();
      const pending = await journal.pendingAccessReview(identity);
      if (pending) return { pending };
      return { review: (await employee.access.reviewStatus()).review };
    },
  };
}

export type Customer = Awaited<ReturnType<typeof bindCustomer>>;
