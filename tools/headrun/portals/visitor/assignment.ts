import type { ApiClient } from '../../../../packages/api-clients/src';
import type { Authority } from '@rmz/contracts';
import type { ReactNode } from 'react';
import { expiresAt } from '../../../../apps/web/visitor/src/access';
import { bindVisitor } from '../../../../apps/web/visitor/src/connected';
import type { Presenter } from '../../../../apps/web/visitor/src/pass';
import type { PilotSession } from '../../client';

export type Binding = NonNullable<ReturnType<typeof bindVisitor>>;
// This transient navigation hint cannot grant parking access. It is consumed
// only by a fresh binding for the same browser session, member and ticket.
export type ParkingView = { current: { session: string; member: string; ticket: string } | undefined };
export type Service = NonNullable<PilotSession['outstandingVisitor']>[number];

export function refreshVisit() {
  // No proof or assignment in a hint. The observer closes all old clients and
  // asks for another authenticated snapshot under this same browser login.
  window.dispatchEvent(new Event('rmz-visitor-refresh'));
}

function grant(session: PilotSession, id: string | undefined, resource: string, version: number) {
  return session.authorities.find(row => row.grantId === id && row.resource === resource &&
    row.principal === (session.visitor?.guestId ?? session.outstandingVisitor?.[0]?.guestId ?? 'pilot-visitor') && row.role === 'visitor' && !row.shiftId &&
    row.tenant === 'headrun' && row.campus === 'headrun-pilot' && row.sessionId === session.sessionId &&
    row.grantVersion === version);
}

export async function openVisit(session: PilotSession, signal: AbortSignal, present: Presenter,
  selected?: Service, reader?: (campus: string, outlet: string, openFood: () => void) => ReactNode,
  parkingView?: ParkingView): Promise<Binding | undefined> {
  const active = session.visitor;
  if (signal.aborted || session.portal !== 'visitor' || (active && session.outstandingVisitor) ||
      (selected && !session.outstandingVisitor?.includes(selected))) return;
  const visitor = selected ?? active;
  if (!visitor || !expiresAt(visitor)) return;
  const { version, grantActive, grantStartsAtMs, grantEndsAtMs, sessionActive, sessionExpiresAtMs,
    visitId, memberId, entitlementId, invitationId, towerId } = visitor;
  const access = {
    version, grantActive, grantStartsAtMs, grantEndsAtMs, sessionActive,
    sessionExpiresAtMs: Math.min(sessionExpiresAtMs, Date.parse(session.expiresAt)),
    visitId, memberId, entitlementId, invitationId, towerId,
  };
  if (!expiresAt(access)) return;
  const member = grant(session, visitor.grantId, selected?.resourceId ?? memberId, version);
  const tower = grant(session, visitor.towerGrantId, towerId, version);
  const payment = active?.parkingPayer;
  const payer = payment && grant(session, payment.grantId, payment.resourceId, payment.parkingVersion);
  if (!member || (active && (active.parentGrantId !== member.grantId || !tower)) ||
      (selected && ((selected.kind === 'CLAIM') !== !!tower || (selected.kind !== 'CLAIM' && selected.towerGrantId))) ||
      (payment && (!payer || payment.parentGrantId !== member.grantId || payment.resourceId !== active.parkingId))) return;

  const resources = new Set<{ close(): void }>();
  let retired = false;
  const close = () => {
    if (retired) return;
    retired = true;
    for (const resource of resources) resource.close();
    resources.clear();
  };
  signal.addEventListener('abort', close, { once: true });

  async function forGrant(authority: Authority, writable: boolean) {
    const api = session.createClient(authority);
    resources.add(api);
    // Read-only grants never open a journal. Storage failure blocks changes
    // without preventing the separate, non-journalled pass and SOS flows.
    const journal = writable ? await session.journal(authority, api).catch(() => undefined) : undefined;
    if (retired) journal?.close();
    else if (journal) resources.add(journal);
    return { authority, api, journal };
  }

  let binding: Binding | undefined;
  try {
    if (selected && !await session.revalidate(signal)) return;
    if (signal.aborted) return;
    const [primary, workplace, finance] = await Promise.all([
      forGrant(member, !!active || selected?.kind === 'PARKING_PAYMENT'),
      tower && forGrant(tower, !!active),
      payer && forGrant(payer, true),
    ]);
    if (signal.aborted) return;
    if (active && workplace) {
      const { campusLabel, destinationLabel, staffedContact, route, matchedItemId, parkingId, claimId, orderIds,
        services, outletIds, eligibilityVersion, eligibilityExpiresAtMs } = active;
      const prior = parkingView?.current;
      const resumeParking = !!parkingId && !payment && prior?.session === session.sessionId &&
        prior.member === memberId && prior.ticket === parkingId;
      if (parkingView) parkingView.current = undefined;
      // A different browser can rotate the member grant at reception. Ask the
      // session owner before replaying a read under an obsolete grant. Never
      // retry a command, move data between clients or override a server denial.
      let checking: Promise<boolean> | undefined;
      const checkMember = () => {
        if (retired || signal.aborted) return Promise.resolve(false);
        checking ??= session.revalidate(signal).finally(() => { checking = undefined; });
        return checking;
      };
      const api: ApiClient = {
        ...primary.api,
        async call(operation, input, options) {
          // The itinerary can observe the end of the payer grant before
          // the ticket's own poll sees the settlement receipt. Remember only
          // which verified ticket this session opened, never its balance.
          if (operation === 'getParkingSession' && payment && parkingId && parkingView &&
              !retired && !signal.aborted && 'id' in input && input.id === parkingId) {
            parkingView.current = { session: session.sessionId, member: memberId, ticket: parkingId };
          }
          if ((options?.previous || options?.refresh) &&
              (operation === 'getVisitorItinerary' || operation === 'listCampusAlerts' ||
               operation === 'getIncident' || operation === 'getAccessOperationStatus')) {
            if (!await checkMember() || retired || signal.aborted || options.signal?.aborted)
              throw new DOMException('Visit changed', 'AbortError');
          }
          return primary.api.call(operation, input, options);
        },
      };
      binding = bindVisitor(api, member, {
        ...access, kind: 'VISIT', services, outletIds, eligibilityVersion, eligibilityExpiresAtMs,
        visit: {
          id: visitId, memberId, campusLabel, destinationLabel, staffedContact, route, present, pilot: true,
          // A named invitation pins the entire schedule. The authenticated
          // context re-reads S05 and retires this binding on any change.
          membership: active.guestId && route && active.state ? {
            check: checkMember,
            covers: current => current.id === visitId && current.memberId === memberId &&
              current.entitlementId === entitlementId && current.version === version &&
              Date.parse(current.startsAt) === grantStartsAtMs && Date.parse(current.endsAt) === grantEndsAtMs &&
              current.meetingPlaceId === route.toLocationId,
          } : undefined,
          pilotVehicleRef: active.guestId && services.includes('PARKING') && /^[a-f0-9-]{36}$/.test(memberId)
            ? 'vehicle-guest-m' + memberId.replaceAll('-', '') : undefined,
          match: matchedItemId ? { itemId: matchedItemId } : undefined,
          arrival: active.state, refresh: refreshVisit, parkingId, claimId, orderIds, resumeParking,
          onSettled: payment && parkingId ? () => {
            if (retired || signal.aborted) return;
            // Settlement ends the child grant. Renew now so the next unrelated
            // form is not discarded during its journal authorisation check.
            void session.revalidate(signal);
          } : undefined,
          menuOnly: active.state !== 'ARRIVED' || !services.includes('FOOD_PAYMENT'),
          outletId: outletIds.length === 1 ? outletIds[0] : undefined,
          outletReader: reader && outletIds.length === 1 ? openFood => reader(member.campus, outletIds[0], openFood) : undefined,
        },
        workplace: { ...access, ...workplace, kind: 'VISIT_TOWER', parentGrantId: active.parentGrantId },
        parkingPayer: payment && finance ? {
          ...access, ...finance, kind: 'VISIT_PARKING_PAYMENT', parentGrantId: payment.parentGrantId,
          resourceId: payment.resourceId, parkingVersion: payment.parkingVersion, obligationId: payment.obligationId,
          services: ['PARKING_PAYMENT'], eligibilityVersion, eligibilityExpiresAtMs,
        } : undefined,
      }, 'PILOT', primary.journal);
    } else if (selected) {
      const { kind, resourceId } = selected;
      binding = bindVisitor(primary.api, member, {
        ...access, kind, ...(kind === 'CLAIM' ? { claimId: resourceId } : { resourceId }),
        remaining: { id: visitId, memberId, kind, resourceId },
        workplace: workplace && { ...access, ...workplace, kind: 'CLAIM_TOWER',
          parentGrantId: member.grantId, claimId: resourceId },
      }, 'PILOT', primary.journal);
    }
    if (binding) {
      // The app retires every SDK on a revocation, loss of focus, or switch.
      // Also close the associated encrypted journals on that same boundary.
      resources.delete(primary.api);
      if (workplace) resources.delete(workplace.api);
      if (finance) resources.delete(finance.api);
      const retire = binding.session.close;
      resources.add({ close: retire });
      binding.session.close = close;
    }
    return binding;
  } finally {
    if (!binding) close();
  }
}
