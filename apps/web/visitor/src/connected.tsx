'use client';

import type { ApiClient } from '@rmz/api-clients';
import type { BrowserJournalPort } from '@rmz/api-clients/src/browser-journal';
import { operations, type Authority, type Input, type Output, type OperationName } from '@rmz/contracts';
import {
  QuerySessionProvider, useCreateIncident, useGetAccessOperationStatus, useGetIncident,
  useGetIdentitySession, useGetItemClaim, useGetOutstandingVisitService, useGetVisitorItinerary,
  useIssueVisitorHandoff,
  useListCampusAlerts, useQuerySession, useUpdateIncidentLocation, useVerifySignIn, type QuerySession,
} from '@rmz/query-hooks';
import { Action, Card, PortalShell, Status } from '@rmz/web-ui';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { FoodService, LiveDirections, LiveParking, LivePickup, ReadOnlyMenu, refreshOutstanding, Waiting,
  type Checkout, type Outstanding } from './connected-services';
import { Help } from './services';
import { LivePrivacy, WorkplaceSupport, type PrivacyHistory, type Match } from './guest-support';
import {
  Expiring, expiresAt, guestScope, NotGranted, ReviewPending, serviceDeadline,
  type AccessWindow, type GuestScope, type ParkingGrant, type VisitServices, type WorkplaceGrant,
} from './access';
import { RotatingPass, type Presenter } from './pass';
import { Ended, Invitation, Unavailable, Visit } from './visit';

type Proof = Extract<Input<'verifySignIn'>['proof'], { kind: 'VISITOR' }>;
type Exchange = {
  bootstrap: QuerySession;
  takeProof: () => Proof | undefined;
  onVerified: () => void;
};

export function InvitationExchange({ exchange }: { exchange: Exchange }) {
  return <QuerySessionProvider session={exchange.bootstrap}><OpenLink {...exchange} /></QuerySessionProvider>;
}

function OpenLink({ takeProof, onVerified, bootstrap }: Exchange) {
  const verify = useVerifySignIn();
  const used = useRef(false);
  const [missing, setMissing] = useState(false);
  if (missing || verify.isError || verify.data?.result.state === 'REVIEW') return <Unavailable />;
  return <Invitation busy={verify.isPending || verify.isSuccess} onOpen={() => {
    if (used.current) return;
    used.current = true;
    const proof = takeProof();
    if (!proof) return setMissing(true);
    verify.mutate({ input: { proof }, idempotencyKey: crypto.randomUUID() }, {
      onSuccess({ result }) {
        if (result.state === 'SIGNED_IN') {
          bootstrap.close();
          onVerified();
        }
      },
    });
  }} />;
}

type Active = Input<'getVisitorItinerary'> & {
  campusLabel: string;
  destinationLabel: string;
  route?: Input<'getIndoorRoute'>;
  parkingId?: string;
  resumeParking?: boolean;
  onSettled?: () => void;
  pilotVehicleRef?: string;
  outletId?: string;
  outletReader?: (openFood: () => void) => ReactNode;
  orderIds?: readonly string[];
  arrival?: 'EXPECTED' | 'ARRIVED';
  refresh?: () => void;
  menuOnly?: boolean;
  pilot?: boolean;
  membership?: { covers: (value: Output<'getVisitorItinerary'>) => boolean; check: () => Promise<boolean> };
  staffedContact: string;
  transfer?: (handoff: Output<'issueVisitorHandoff'>) => Promise<void>;
  lastLocation?: Input<'createIncident'>['location'];
  present?: Presenter;
  privacyRequests?: PrivacyHistory;
  match?: Match;
  claimId?: string;
};
type Assignment = ({ visit: Active; remaining?: never } | { remaining: Outstanding; visit?: never }) & AccessWindow & VisitServices & {
  kind: 'VISIT' | Outstanding['kind'];
  visitId: string;
  memberId: string;
  resourceId?: string;
  claimId?: string;
  parentGrantId?: never;
  workplace?: WorkplaceGrant;
  parkingPayer?: ParkingGrant;
};

function restricted(actor: Authority, ...keys: OperationName[]) {
  const allowed = new Set<string>(keys.map(key => operations[key].permission));
  return actor.permissions.every(p => allowed.has(p));
}

function validTower(parent: Authority, assignment: Assignment, grant: WorkplaceGrant) {
  const actor = grant.authority;
  const visit = assignment.visit ?? assignment.remaining;
  if (!expiresAt(grant) || grant.version !== assignment.version || grant.entitlementId !== assignment.entitlementId ||
      grant.invitationId !== assignment.invitationId ||
      grant.towerId !== assignment.towerId || actor.resource !== grant.towerId ||
      grant.memberId !== visit.memberId || grant.visitId !== visit.id ||
      grant.parentGrantId !== parent.grantId || actor.grantId === parent.grantId ||
      actor.role !== 'visitor' || actor.shiftId || actor.sessionId !== parent.sessionId ||
      actor.principal !== parent.principal || actor.tenant !== parent.tenant || actor.campus !== parent.campus ||
      !grant.api.matches(actor)) return false;
  if (assignment.remaining) return assignment.remaining.kind === 'CLAIM' && grant.kind === 'CLAIM_TOWER' &&
    grant.claimId === assignment.remaining.resourceId && restricted(actor, 'getItemClaim');
  return grant.kind === 'VISIT_TOWER' && !grant.claimId && restricted(actor, 'getIndoorRoute',
    'listWayfindingLocations', 'reportWorkplaceItem', 'createItemClaim', 'getItemClaim', 'getWorkplaceOperation');
}

function validParkingPayer(parent: Authority, assignment: Assignment, child: ParkingGrant) {
  const actor = child.authority;
  const { visit, workplace } = assignment;
  return !!visit && child.kind === 'VISIT_PARKING_PAYMENT' && !!expiresAt(child) &&
    serviceDeadline(assignment) > 0 && serviceDeadline(child) > 0 &&
    child.eligibilityVersion === assignment.eligibilityVersion && child.eligibilityExpiresAtMs === assignment.eligibilityExpiresAtMs &&
    child.outletIds === undefined && actor.grantVersion === child.parkingVersion &&
    assignment.services?.includes('PARKING') && child.services?.length === 1 && child.services[0] === 'PARKING_PAYMENT' &&
    child.invitationId === assignment.invitationId && child.visitId === assignment.visitId &&
    child.memberId === assignment.memberId && child.entitlementId === assignment.entitlementId &&
    child.towerId === assignment.towerId && child.parentGrantId === parent.grantId &&
    child.version >= assignment.version && child.resourceId === visit.parkingId && actor.resource === child.resourceId &&
    ![assignment.memberId, assignment.towerId, parent.tenant, parent.campus].includes(child.resourceId) &&
    Number.isSafeInteger(child.parkingVersion) && child.parkingVersion > 0 && !!child.obligationId &&
    actor.role === 'visitor' && !actor.shiftId && actor.principal === parent.principal && actor.sessionId === parent.sessionId &&
    actor.tenant === parent.tenant && actor.campus === parent.campus && actor.grantId !== parent.grantId &&
    actor.grantId !== workplace?.authority.grantId && child.api.matches(actor) &&
    actor.permissions.length === 4 && restricted(actor, 'getPaymentIntent', 'getPaymentMethods', 'startPaymentAttempt', 'getFinanceOperation');
}

// Only the browser session owner calls this with fresh server-issued grants.
// No service credentials, authority or rendered pass cross server component props.
export function bindVisitor(api: ApiClient, authority: Authority, assignment: Assignment, checkout?: Checkout,
  journal?: BrowserJournalPort) {
  const { visit, remaining, workplace: child, parkingPayer } = assignment;
  if (parkingPayer && (!validParkingPayer(authority, assignment, parkingPayer) ||
      parkingPayer.api === api || parkingPayer.api === child?.api ||
      (parkingPayer.journal && (parkingPayer.journal === journal || parkingPayer.journal === child?.journal)))) return;
  const target = visit ?? remaining;
  if (!target || assignment.parentGrantId !== undefined || assignment.visitId !== target.id ||
    assignment.memberId !== target.memberId || assignment.memberId === assignment.towerId) return;
  if (visit && (assignment.kind !== 'VISIT' || assignment.resourceId !== undefined ||
    assignment.claimId !== undefined || !operations.getVisitorItinerary.input.safeParse({ id: visit.id, memberId: visit.memberId }).success)) return;
  const resource = visit?.memberId ?? remaining?.resourceId;
  const until = Math.min(expiresAt(assignment), child ? expiresAt(child) : Infinity);
  if (!until || !!visit === !!remaining || authority.role !== 'visitor' || authority.shiftId ||
      authority.resource !== resource || !api.matches(authority) ||
      !authority.permissions.includes((visit ? operations.getVisitorItinerary : operations.getOutstandingVisitService).permission) ||
      (child && (!validTower(authority, assignment, child) || child.api === api || (journal && child.journal === journal)))) return;
  if (remaining) {
    if (assignment.kind !== remaining.kind || !operations.getOutstandingVisitService.input.safeParse(remaining).success ||
      assignment.services !== undefined || assignment.outletIds !== undefined ||
      assignment.eligibilityVersion !== undefined || assignment.eligibilityExpiresAtMs !== undefined ||
      resource === assignment.memberId || resource === assignment.towerId ||
      (remaining.kind === 'CLAIM' ? assignment.claimId !== resource || assignment.resourceId !== undefined :
        assignment.resourceId !== resource || assignment.claimId !== undefined)) return;
    const rights: Record<Outstanding['kind'], OperationName[]> = {
      CLAIM: [], ORDER: ['getFoodOrder'], RETURN: ['getParkingSession', 'getValetPin'],
      PARKING_PAYMENT: ['getParkingSession', 'getPaymentIntent', 'getPaymentMethods', 'startPaymentAttempt', 'getFinanceOperation'],
    };
    if (!Object.hasOwn(rights, remaining.kind) ||
        !restricted(authority, 'getOutstandingVisitService', ...rights[remaining.kind])) return;
  }
  const scope = guestScope(api, authority, assignment, journal);
  const workplace = child && guestScope(child.api, child.authority, child, child.journal);
  const payer = parkingPayer && {
    ...guestScope(parkingPayer.api, parkingPayer.authority, parkingPayer, parkingPayer.journal),
    obligationId: parkingPayer.obligationId, parkingVersion: parkingPayer.parkingVersion,
    expires: new Date(Math.min(expiresAt(parkingPayer), serviceDeadline(parkingPayer))).toISOString(),
  };
  const { session } = scope;
  const close = session.close;
  session.close = () => { payer?.session.close(); workplace?.session.close(); close(); };
  // Retain the approved targets across re-renders even if the adapter reuses a mutable record.
  const snapshot: Assignment = assignment.visit
    ? { ...assignment, visit: Object.freeze({ ...assignment.visit }) }
    : { ...assignment, remaining: Object.freeze({ ...assignment.remaining }) };
  return { session, scope, workplace, payer, assignment: Object.freeze(snapshot), checkout, expires: new Date(until).toISOString() };
}
type Binding = NonNullable<ReturnType<typeof bindVisitor>>;

export function VisitorClient({ binding, exchange, children }: { binding?: Binding; exchange?: Exchange; children?: ReactNode }) {
  if (!binding && exchange) return <InvitationExchange exchange={exchange} />;
  if (!binding) return <Invitation>{children}</Invitation>;
  return <BoundVisit {...binding} />;
}

function BoundVisit({ session, assignment, checkout, scope, workplace, payer, expires }: Binding) {
  const [locked, lock] = useState<QuerySession | undefined>(() =>
    typeof document !== 'undefined' && (document.hidden || !navigator.onLine) ? session : undefined);
  const stop = useCallback(() => { session.close(); lock(session); }, [session]);
  useEffect(() => {
    // A hidden or disconnected tab cannot automatically regain authority. A
    // fresh session must be bound by the owner, even on a bfcache restore.
    if (locked === session) {
      session.close();
      return;
    }
    const visibility = () => { if (document.hidden) stop(); };
    const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('rmz-visitor-access') : undefined;
    channel?.addEventListener('message', stop);
    window.addEventListener('offline', stop);
    window.addEventListener('pagehide', stop);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      channel?.close();
      window.removeEventListener('offline', stop);
      window.removeEventListener('pagehide', stop);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [locked, session, stop]);
  if (locked === session) return assignment.visit?.pilot || checkout === 'PILOT' ?
    <PilotVisitState denied /> : <Unavailable offline={!navigator.onLine} />;
  return <QuerySessionProvider session={session}><Expiring until={expires} stop={stop}>
    {assignment.visit
      ? <FullVisit payer={payer} entitlementId={assignment.entitlementId} scope={scope} workplace={workplace} visit={assignment.visit} checkout={checkout} stop={stop} />
      : <Remaining scope={scope} workplace={workplace} input={assignment.remaining} checkout={checkout} stop={stop} />}
  </Expiring></QuerySessionProvider>;
}

type ServiceProps = { scope: GuestScope; payer?: Binding['payer']; workplace?: GuestScope; checkout?: Checkout; stop: () => void };
function PilotVisitState({ denied }: { denied: boolean }) {
  return <PortalShell title="Pilot visit">
    {denied ? <Status state="denied">We couldn’t verify this visit. Ask pilot reception for help.
      {' '}<a href="/visitor">Check current services</a></Status> : <Waiting />}
  </PortalShell>;
}

function FullVisit({ visit, entitlementId, ...services }: ServiceProps & { visit: Active; entitlementId: string }) {
  const { stop } = services;
  const membership = visit.pilot ? visit.membership : undefined;
  const itinerary = useGetVisitorItinerary({ id: visit.id, memberId: visit.memberId },
    { poll: { kind: 'arrival', terminal: current => membership?.covers(current) ?? false } });
  const value = itinerary.data;
  const pinned = !!value && membership?.covers(value);
  useEffect(() => {
    if (!pinned || !membership) return;
    // Keep checking the writer every five seconds. A second itinerary GET
    // after that check can race a scan on a different reception tablet.
    // Manual refresh, pass issuance and other mutations still fetch in full.
    let active = true;
    const check = () => {
      void membership.check().then(current => { if (active && !current) stop(); },
        () => { if (active) stop(); });
    };
    const timer = setInterval(check, 5_000);
    return () => { active = false; clearInterval(timer); };
  }, [membership, pinned, stop]);
  const changed = !!visit.refresh && !!value && value.id === visit.id && value.memberId === visit.memberId &&
    value.entitlementId === entitlementId && value.version > services.scope.proofVersion;
  const invalid = changed || itinerary.isError || !!value && (value.id !== visit.id || value.memberId !== visit.memberId ||
    value.entitlementId !== entitlementId || value.version < services.scope.proofVersion);
  useEffect(() => {
    if (invalid) stop();
    if (changed) visit.refresh?.();
  }, [invalid, stop, changed, visit]);
  if (visit.pilot && (!value || invalid)) return <PilotVisitState denied={invalid} />;
  if (!value) return itinerary.isError ? <Unavailable /> : <Invitation><Waiting /></Invitation>;
  if (invalid) return <Unavailable />;
  return <Expiring key={value.endsAt} until={value.endsAt} stop={stop}>
    <Dashboard key={value.entitlementId} visit={visit} itinerary={value} {...services} />
  </Expiring>;
}

function Dashboard({ visit, itinerary, checkout, scope, workplace, payer, stop }: ServiceProps & {
  visit: Active; itinerary: Output<'getVisitorItinerary'>;
}) {
  const alerts = useListCampusAlerts({}, { enabled: scope.can('listCampusAlerts'), poll: { kind: 'arrival', terminal: () => false } });
  const incident = useCreateIncident();
  const [operation, setOperation] = useState<string>();
  const route = visit.route;
  const sos = { scope, contact: visit.staffedContact };
  return <Visit itinerary={itinerary} campus={visit.campusLabel} destination={visit.destinationLabel} pilot={visit.pilot}
    arrival={visit.arrival} refresh={visit.refresh} resumeParking={visit.resumeParking && !!visit.parkingId && scope.parking}
    outletReader={visit.pilot && visit.outletId && scope.serviceExpiry && scope.menu(visit.outletId) ?
      visit.outletReader : undefined}
    pass={!visit.present || !scope.can('issueCampusCredential')
      ? <Status state="offline">Pass display unavailable. Ask reception for assistance.</Status>
      : <RotatingPass itinerary={itinerary} present={visit.present} stop={stop}
        confirmIssue={visit.pilot ? { alerts: scope.can('listCampusAlerts') } : undefined} />}
    sosActive={!!operation} sendSOS={() => {
      const id = crypto.randomUUID();
      setOperation(id);
      if (scope.can('createIncident')) incident.mutate({ idempotencyKey: id, input: { signalId: id, location: visit.lastLocation } });
    }}
    sos={incident.data && scope.can('getIncident') ? <Incident {...sos} id={incident.data.incidentId} />
      : incident.isError && operation && scope.can('getAccessOperationStatus', 'getIncident')
        ? <CheckIncident {...sos} id={operation} /> : <Help contact={visit.staffedContact} />}
    alerts={alerts.data?.alerts.map(item => <Status key={item.broadcastId}
      state={item.kind === 'DRILL' ? 'default' : 'error'}>
      {item.kind === 'DRILL' ? 'Drill' : 'Emergency'} · {item.message}
    </Status>)}
    screens={{
      Directions: route?.stepFree && route.toLocationId === itinerary.meetingPlaceId && workplace?.can('getIndoorRoute')
        ? <QuerySessionProvider session={workplace.session}>
          <LiveDirections input={route} tower={workplace.resource} choose={!!visit.pilot && workplace.can('listWayfindingLocations')} />
        </QuerySessionProvider>
        : <Status state="empty">Ask reception for step-free directions to your meeting.</Status>,
      Parking: !visit.parkingId ? <Status state="empty">{visit.pilot ? scope.parking ?
        'No parking session is linked yet. Ask the pilot attendant to register your vehicle, then refresh your visit.' :
        'Parking is unavailable for this test visit.' : 'No parking session linked. Use your campus pass at the gate.'}
        {visit.pilot && scope.parking && visit.pilotVehicleRef &&
          <p>Show this parking reference only to the attendant. <code style={{ overflowWrap: 'anywhere' }}>
            {visit.pilotVehicleRef}</code></p>}
        {scope.parking && visit.refresh && <Action tone="secondary" onClick={visit.refresh}>Refresh parking</Action>}
      </Status>
        : !scope.serviceExpiry || !scope.parking ? <NotGranted /> : <Expiring until={scope.serviceExpiry}>
          <LiveParking scope={scope} id={visit.parkingId} checkout={checkout} onSettled={visit.onSettled}
            payer={payer && itinerary.version >= payer.proofVersion ? payer : undefined} />
          {visit.refresh && <Action tone="secondary" onClick={visit.refresh}>Refresh parking access</Action>}
        </Expiring>,
      Food: !visit.outletId ? <Status state="empty">Open the outlet code in this browser to see the pickup menu.</Status>
        : !scope.serviceExpiry || !scope.menu(visit.outletId) ? <NotGranted /> : <Expiring until={scope.serviceExpiry}>
          {visit.menuOnly === true ? <ReadOnlyMenu outlet={visit.outletId} awaitingReception={visit.arrival === 'EXPECTED'} /> :
            <FoodService scope={scope} outlet={visit.outletId} checkout={checkout} orders={visit.orderIds} />}
        </Expiring>,
      Privacy: visit.pilot && !scope.can('getConsentChoices') && !scope.can('getIdentityPrivacy')
        ? <Card title="Privacy during your test visit">
          <p>Use fictional details only. Keep your pass, collection codes and PINs private.</p>
          <p>This assigned pilot visit has no personal privacy account. Ask the pilot administrator about access, deletion or consent choices.</p>
        </Card> : <LivePrivacy scope={scope} history={visit.privacyRequests} />,
      Help: <div className="visit-flow">
        {workplace ? <QuerySessionProvider session={workplace.session}>
          <WorkplaceSupport scope={workplace} match={visit.match} claimId={visit.claimId} />
        </QuerySessionProvider> : <NotGranted />}
        {visit.transfer && scope.can('getIdentitySession', 'issueVisitorHandoff') && <BrowserTransfer transfer={visit.transfer} />}
      </div>,
    }}>
    <ReviewPending scope={scope} />
    <small>Campus assistance · {visit.staffedContact}</small>
  </Visit>;
}

function BrowserTransfer({ transfer }: { transfer: NonNullable<Active['transfer']> }) {
  const identity = useGetIdentitySession({});
  const issue = useIssueVisitorHandoff();
  const { guard } = useQuerySession();
  const [state, setState] = useState<'idle' | 'waiting' | 'sent' | 'failed'>('idle');
  const current = identity.data;
  async function handoff() {
    if (!current || state !== 'idle') return;
    setState('waiting');
    try {
      const result = await issue.mutateAsync({ idempotencyKey: crypto.randomUUID(),
        input: { id: current.sessionId, expectedVersion: current.version } });
      issue.reset();
      if (Date.parse(result.expiresAt) <= Date.now()) throw new Error();
      await transfer(result);
      guard(() => setState('sent'))();
    } catch {
      guard(() => setState('failed'))();
    }
  }
  return <Card title="Continue in another browser" description="Moving your visit ends access in this browser.">
    {state === 'sent' ? <Status state="pending">Complete the one-time transfer in your other browser.</Status>
      : state === 'failed' ? <Status state="error">Transfer unconfirmed. Ask reception for help.</Status>
        : !current ? <Waiting error={identity.error} retry={identity.refetch} />
          : <Action busy={state === 'waiting'} onClick={() => void handoff()}>Start one-time transfer</Action>}
  </Card>;
}

type SafetyProps = { id: string; contact: string; scope: GuestScope };
function CheckIncident({ id, contact, scope }: SafetyProps) {
  const check = useGetAccessOperationStatus({ id }, { poll: { kind: 'sos', terminal: value => value.status !== 'PENDING' } });
  const result = check.data;
  return result?.status === 'COMMITTED' && result.operationId === id && result.resultId
    ? <Incident scope={scope} id={result.resultId} contact={contact} />
    : <Help contact={contact} />;
}

function Incident({ id, contact, scope }: SafetyProps) {
  const detail = useGetIncident({ id }, { poll: { kind: 'sos', terminal: value => value.state === 'CLOSED' } });
  const update = useUpdateIncidentLocation();
  const incident = detail.data;
  if (incident?.incidentId !== id) return <Help contact={contact} />;
  return <Help state={incident.state} contact={contact} busy={update.isPending || update.isError}
    update={!scope.can('updateIncidentLocation') ? undefined : landmark => update.mutate({ input: { id, expectedVersion: incident.version,
      location: { source: 'MANUAL', observedAt: new Date().toISOString(), landmark } }, idempotencyKey: crypto.randomUUID() })}>
    {update.isSuccess && <Status state="success">Landmark shared.</Status>}
    {update.isError && <Status state="error">Landmark unconfirmed. Tell campus security where you are.</Status>}
  </Help>;
}

function Remaining({ input, checkout, stop, scope, workplace }: ServiceProps & { input: Outstanding }) {
  const owner = useQuerySession();
  const check = useGetOutstandingVisitService(input, { poll: { kind: 'order', terminal: () => false } });
  const allowed = check.data;
  return <Ended pilot={checkout === 'PILOT'}>
    {!allowed ? <Waiting error={check.error} retry={check.refetch} /> :
      allowed.resourceId !== input.resourceId || allowed.kind !== input.kind || allowed.version !== scope.proofVersion
        ? <Status state="denied">This service is unavailable.</Status>
        : <Expiring key={allowed.expiresAt} until={allowed.expiresAt} stop={stop}>
          {input.kind === 'ORDER' ? <LivePickup scope={scope} id={allowed.resourceId} checkout={checkout} limited />
            : input.kind === 'CLAIM' ? workplace?.can('getItemClaim')
              ? <QuerySessionProvider session={workplace.session}><Claim input={input} owner={owner} version={allowed.version} /></QuerySessionProvider>
              : <NotGranted />
              : <LiveParking scope={scope} id={allowed.resourceId} checkout={checkout} outstanding={input} />}
        </Expiring>}
  </Ended>;
}

function Claim({ input, owner, version }: { input: Outstanding; owner: ReturnType<typeof useQuerySession>; version: number }) {
  const id = input.resourceId;
  const claim = useGetItemClaim({ id });
  const session = useQuerySession();
  async function refresh() {
    if (await refreshOutstanding(owner, input, version)) await claim.refetch();
  }
  if (!claim.data) return <Waiting error={claim.error} retry={refresh} />;
  if (claim.data.id !== id || claim.data.state === 'DENIED' || claim.data.state === 'RETURNED')
    return <Status state="empty">This claim is closed.</Status>;
  return <Card title="Lost item claim">
    <p>{claim.data.state === 'VERIFIED' ? 'Verified. Ask reception about collection.' : 'Waiting for reception to review your claim.'}</p>
    <Action busy={claim.isFetching} onClick={session.guard(() => void refresh().catch(() => {}))}>Refresh claim</Action>
  </Card>;
}
