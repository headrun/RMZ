'use client';

import { useEffect, useRef, useState } from 'react';
import { createStore, useStore } from 'zustand';
import type { Output } from '@rmz/contracts';
import { Action } from '@rmz/web-ui';
import { workspaces, type Desk, type Finance, type Panel, type Role, type Safety, type Site } from './model';
import { Workspace } from './workspace';

const morning = '2027-01-05T04:00:00Z';
const midday = '2027-01-05T06:30:00Z';
const campus = 'Sample Park · Tower B · Tenant 01';

// This is a local storyboard. No credentials, wire adapter, persistence, or server effects.
function sample(role: Role) {
  return createStore<Panel>((set): Panel => {
    switch (role) {
      case 'site-admin': {
        let alertKind: Output<'createEmergencyBroadcast'>['kind'] = 'DRILL';
        let cases: Site['review']['cases'] = [
          { caseId: 'Review-024', reason: 'DOMAIN', evidenceRef: 'Domain-12', requestedAt: morning, version: 2 },
          { caseId: 'Review-025', reason: 'LEVEL', evidenceRef: 'Level-18', requestedAt: midday, version: 1 },
        ];
        return {
          role, review: { cases }, tenant: 'Tenant 01', campus: 'Sample Park',
          configureCampusAccess: async input => ({ tenantId: input.id, campusId: 'Sample Park', version: input.expectedVersion + 1 }),
          revokeGrant: async input => ({ grantId: input.id, version: input.expectedVersion + 1, localAccess: 'DENIED', legacyDenial: 'PENDING' }),
          createEmergencyBroadcast: async input => ({ broadcastId: 'Alert-19', kind: alertKind = input.kind, version: 1, state: 'QUEUED' }),
          getEmergencyBroadcast: async input => ({ broadcastId: input.id, kind: alertKind, version: 2, state: 'PARTIAL_FAILURE', cohorts: [
            { cohort: 'PILOT', intended: 16, delivered: 16, pending: 0, failed: 0 },
            { cohort: 'LEGACY', intended: 5, delivered: 2, pending: 2, failed: 1 },
            { cohort: 'ACTIVE_VISITOR', intended: 3, delivered: 3, pending: 0, failed: 0 },
          ] }),
          decideVerification: async input => {
            cases = cases.filter(item => item.caseId !== input.id);
            set({ review: { cases } });
            return { caseId: input.id, version: input.expectedVersion + 1, state: input.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED' };
          },
          registerTenant: async input => ({ tenantId: input.registrationRef, appointmentId: 'Appointment-17', campusId: 'Sample', version: 1 }),
          assignOperatorDuty: async input => ({
            grantId: 'Duty-27', version: 1, role: input.targetRole, resourceId: input.resourceId,
            level: 2, startsAt: input.startsAt, endsAt: input.endsAt,
          }),
        };
      }
      case 'lobby-manager': {
        let conversation: Output<'getHelpHistory'> = {
          helpCase: { id: 'Help-23', version: 1, channel: 'CHAT', subject: 'Locker hours', state: 'OPEN', updatedAt: morning },
          messages: [{ id: 'Question-1', sequence: 1, sender: 'REQUESTER', body: 'When do lockers open?', sentAt: morning }],
          nextCursor: null,
        };
        function answer(body: string, resolved: boolean) {
          const helpCase = { ...conversation.helpCase, version: conversation.helpCase.version + 1,
            state: resolved ? 'RESOLVED' as const : 'OPEN' as const };
          conversation = { ...conversation, helpCase, messages: [...conversation.messages, {
            id: 'Message-' + helpCase.version, sender: 'LOBBY', body, sequence: helpCase.version, sentAt: midday,
          }] };
          set({ conversation, cases: { cases: [helpCase], nextCursor: null } });
          return helpCase;
        }
        let requests: Output<'listServiceRequests'>['requests'] = [
          { id: 'Repair-48', title: 'Cooling stopped in the meeting room', locationId: 'Room-6B',
            towerId: 'Tower-B', priority: 'HIGH', state: 'OPEN', overdue: true, dueAt: morning, updatedAt: morning, version: 1 },
          { id: 'Repair-51', title: 'Lift lobby lighting', locationId: 'Level-4',
            towerId: 'Tower-B', priority: 'NORMAL', state: 'IN_PROGRESS', overdue: false, dueAt: midday, updatedAt: morning, version: 2 },
          { id: 'Repair-33', title: 'Lobby entrance mat', locationId: 'Lobby',
            towerId: 'Tower-B', priority: 'NORMAL', state: 'CLOSED', overdue: false, dueAt: morning, updatedAt: morning, version: 3 },
        ];
        return {
          cases: { cases: [conversation.helpCase], nextCursor: null },
          openHelp: () => set({ conversation }),
          replyToHelpCase: async input => answer(input.body, false),
          resolveHelpCase: async input => answer(input.resolution, true),
          selectClosed: id => set({ rating: { kind: 'SERVICE', id, count: 1, scoreSum: 4 } }),
          role, issues: { requests, nextCursor: null },
          bookings: { items: [
            { bookingId: 'Booking-45', resourceId: 'Room-5C', kind: 'MEETING_ROOM', label: 'Meeting room 5C',
              slotId: 'slot-5', owner: 'LEGACY', state: 'CONFIRMED', startsAt: morning, endsAt: midday, version: 1, overdue: false },
          ] },
          assignServiceRequest: async input => {
            const assigned = { ...requests[0], state: 'ASSIGNED' as const, version: input.expectedVersion + 1 };
            requests = [assigned, ...requests.slice(1)];
            set({ issues: { requests, nextCursor: null } });
            return assigned;
          },
        };
      }
      case 'reception': {
        let visit: Desk['visits']['visits'][number] = {
          id: 'Visit-6', version: 1, hostId: 'Host-7', meetingPlaceId: 'Room-6B', startsAt: morning, endsAt: midday,
          totalMembers: 2, arrivalCount: 1, members: [
            { memberId: 'Member-1', guestId: 'Guest-11', delivery: 'DELIVERED', state: 'EXPECTED', version: 1 },
            { memberId: 'Member-2', guestId: 'Guest-12', delivery: 'DELIVERED', state: 'ARRIVED', version: 2 },
          ],
        };
        let parcels: Desk['parcels']['parcels'] = [
          { id: 'Parcel-31', locationId: 'Desk-B', state: 'HELD', release: 'APPROVED', custody: { state: 'ACCEPTED' }, mine: true, version: 3 },
          { id: 'Parcel-34', locationId: 'Desk-B', state: 'HELD', release: 'PENDING', custody: { state: 'ACCEPTED' }, mine: true, version: 1 },
        ];
        function transfer(id: string, offered: boolean) {
          const row = parcels.find(item => item.id === id)!;
          const updated: Desk['parcels']['parcels'][number] = { ...row, version: row.version + 1,
            mine: !offered, awaitingMe: offered, custody: offered ? { state: 'OFFERED', transferId: 'Transfer-3' } : { state: 'ACCEPTED' } };
          parcels = parcels.map(parcel => parcel.id === id ? updated : parcel);
          set({ parcels: { parcels } });
          return updated;
        }
        function mark(memberId: string, state: 'ARRIVED' | 'CHECKED_OUT') {
          visit = { ...visit, arrivalCount: visit.arrivalCount + Number(state === 'ARRIVED'),
            members: visit.members.map(item => item.memberId === memberId ? { ...item, state, version: item.version + 1 } : item) };
          set({ visits: { visits: [visit] } });
        }
        return {
          role, visits: { visits: [visit] }, parcels: { parcels }, sampleCode: '032189',
          scan: async () => ({ validationId: 'Sample-scan', target: {
            id: visit.id, kind: 'VISITOR', memberId: visit.members[0].memberId, version: visit.members[0].version,
          } }),
          offerParcelHandover: async input => transfer(input.id, true),
          acceptParcelHandover: async input => transfer(input.id, false),
          recipient: async () => 'sample-proof',
          checkInVisitor: async input => {
            mark(input.memberId, 'ARRIVED');
            return { id: visit.id, memberId: input.memberId, arrivalId: 'Arrival-19',
              version: input.expectedVersion + 1, state: 'ARRIVED', confirmedAt: morning };
          },
          checkOutVisitor: async input => {
            mark(input.memberId, 'CHECKED_OUT');
            return { id: visit.id, memberId: input.memberId, version: input.expectedVersion + 1,
              state: 'CHECKED_OUT', checkedOutAt: midday };
          },
          logParcel: async input => {
            const row: Desk['parcels']['parcels'][number] = {
              id: 'Parcel-' + (parcels.length + 40), locationId: input.locationId, version: 1,
              state: 'HELD', release: 'PENDING', custody: { state: 'ACCEPTED' },
            };
            parcels = [{ ...row, mine: true }, ...parcels];
            set({ parcels: { parcels } });
            return row;
          },
          collectParcel: async input => {
            if (input.pickupCode !== '032189') throw new Error('BAD_CODE');
            parcels = parcels.map(item => item.id === input.id ? { ...item, state: 'COLLECTED' } : item);
            set({ parcels: { parcels } });
            return { id: input.id, version: input.expectedVersion + 1, state: 'COLLECTED',
              collectionId: 'Collection-2', collectedAt: midday };
          },
        };
      }
      case 'supervisor': {
        let incident: Output<'recordIncidentResponse'> = {
          incidentId: 'SOS-17', state: 'ACKNOWLEDGED', openedAt: morning, escalationLevel: 0, version: 2,
        };
        let history: Output<'getIncident'> = {
          ...incident, location: { source: 'MANUAL', landmark: 'North lift lobby', floor: 'B2', observedAt: morning },
          history: [{ event: 'OPENED', at: morning, version: 1 },
            { event: 'ACCEPTED', at: '2027-01-05T04:00:40Z', version: 2 }],
        };
        const overview = (): Safety['overview'] => ({
          day: '2027-01-05', asOf: midday, openIncidents: 1, closedIncidents: 3, roundsOnTime: 3, roundsDue: 4,
          rows: [
            { kind: 'GATE', gateId: 'Gate-2', status: 'LIVE', denied: 3 },
            { kind: 'DUTY', dutyId: 'Guard-3', zoneId: 'North' },
            { kind: 'ROUND', roundId: 'North-round', dueAt: midday },
            { kind: 'INCIDENT', incident, acknowledgedAt: '2027-01-05T04:00:40Z' },
          ],
        });
        return { role, overview: overview(), history,
          report: { day: '2027-01-05', asOf: midday, freshness: 'CURRENT', version: 1, result: {
            type: 'SECURITY_DAILY', staffedGates: 1, guardsOnDuty: 1, roundsCompleted: 3,
            incidents: 4, responses: 4, medianResponseMs: 44000,
          } },
          inspectRound: id => set({ round: { roundId: id, version: 2, dueAt: midday, remainingCheckpointIds: ['Lift-2'] } }),
          recordIncidentResponse: async ({ response }) => {
            if (response.action === 'OFFER') {
              incident = { ...incident, version: incident.version + 1 };
              history = { ...history, ...incident, history: [...history.history,
                { event: 'OFFERED', at: midday, version: incident.version }] };
              set({ overview: overview(), history });
              return incident;
            }
            incident = { ...incident, escalationLevel: incident.escalationLevel + 1, version: incident.version + 1 };
            history = { ...history, ...incident, history: [...history.history,
              { event: 'ESCALATED', at: midday, version: incident.version }] };
            set({ overview: overview(), history });
            return incident;
          },
        };
      }
      case 'content': {
        let draft: Output<'previewPublication'>['draft'];
        return {
          role, audience: campus,
          createPublication: async input => {
            draft = input.draft;
            const record = { id: 'Notice-18', state: 'DRAFT' as const, version: 1 };
            set({ publication: { ...record, draft, schedule: null }, report: undefined });
            return record;
          },
          revisePublication: async input => {
            draft = input.draft;
            const record = { id: input.id, state: 'DRAFT' as const, version: input.expectedVersion + 1 };
            set({ publication: { ...record, draft, schedule: null } });
            return record;
          },
          schedulePublication: async ({ startsAt, endsAt, id, expectedVersion }) => {
            const record = { id, state: 'SCHEDULED' as const, version: expectedVersion + 1 };
            set({ publication: { ...record, draft, schedule: { startsAt, endsAt } },
              report: { day: '2027-01-05', asOf: midday, freshness: 'CURRENT', version: 1,
                result: { type: 'CONTENT_ENGAGEMENT', publicationId: id, views: 0, taps: 0, redemptions: 0 } } });
            return record;
          },
          withdrawPublication: async input => {
            const result = { id: input.id, state: 'WITHDRAWN' as const, version: input.expectedVersion + 1 };
            set({ publication: { ...result, draft, schedule: null } });
            return result;
          },
        };
      }
      case 'finance': {
        let ledger: Finance['ledger'] = {
          businessDay: '2027-01-05', version: 1, collectedPaise: 4_000_000, benefitPaise: 0, refundedPaise: 0,
          payoutPaise: 3_470_000, retainedPaise: 480_000, feesPaise: 0, taxesPaise: 0,
          heldPaise: 50_000, carriedPaise: 0, unexplainedCount: 0, status: 'OPEN',
        };
        const sale: Output<'getPartnerTerms'> = { partnerId: 'Organiser-4', partnerKind: 'ORGANISER', partnerShareBps: 8800,
          termsId: 'Terms-7', version: 2, rulesId: 'Rules-1', dueBasis: 'POST_EVENT', effectiveAt: morning, delayDays: 1 };
        let account: Output<'getPartnerPayouts'>['items'][number] = { payoutId: 'Payout-9', obligationId: 'Sale-17',
          termsId: sale.termsId, payablePaise: 3520000, heldPaise: 0, instructedPaise: 0, settledPaise: 0, dueAt: midday, version: 1 };
        const dispute: Finance['exceptions']['items'][number] = {
          caseId: 'Dispute-17', category: 'DISPUTE', obligationId: 'Sale-14', status: 'OPEN',
          amountPaise: 50_000, version: 1, openedAt: morning,
        };
        return {
          role, ledger, exceptions: { items: [dispute] },
          report: { day: ledger.businessDay, asOf: midday, freshness: 'CURRENT', version: 1,
            result: { type: 'FINANCE_DAILY', reconciliationId: 'Report-20', collectionsPaise: ledger.collectedPaise,
              refundsPaise: 0, payoutsPaise: ledger.payoutPaise, retainedPaise: ledger.retainedPaise,
              disputedPaise: ledger.heldPaise, carryForwardPaise: 0, unexplainedItems: 0 } },
          selectPartner: id => set({ partner: id, terms: { ...sale, partnerId: id }, payouts: { items: [account] } }),
          getPartnerTerms: async input => ({ ...sale, partnerId: input.id }),
          setPartnerTerms: async input => {
            const { id, expectedVersion, ...values } = input;
            const terms = { ...values, termsId: 'Terms-8', partnerId: id, version: expectedVersion + 1 };
            set({ terms });
            return terms;
          },
          openPayoutDispute: async input => {
            account = { ...account, heldPaise: input.contestedPaise, version: account.version + 1 };
            set({ payouts: { items: [account] } });
            return { disputeId: 'Hold-8', payoutId: account.payoutId, contestedPaise: input.contestedPaise, version: 1, status: 'HELD' };
          },
          resolvePayoutDispute: async input => {
            const contestedPaise = account.heldPaise;
            const released = input.resolution === 'RELEASE';
            account = { ...account, version: account.version + 1, heldPaise: 0,
              payablePaise: account.payablePaise - (released ? 0 : contestedPaise) };
            set({ payouts: { items: [account] } });
            return { disputeId: input.id, payoutId: account.payoutId, contestedPaise, version: 2,
              status: released ? 'RELEASED' : 'ADJUSTED' };
          },
          getRefund: async input => ({ refundId: input.id, obligationId: 'Sale-17', adjustmentId: 'Change-5', cashPaise: 20000,
            benefitPaise: 0, pointsRestored: 0, pointsReversed: 20, status: 'REVERSED', version: 1 }),
          selectTrace: (id, tracePayout) => set({ tracePayout, trace: {
            obligation: { obligationId: id, sourceType: 'FOOD', sourceId: 'Order-14', version: 3, grossPaise: 50_000,
              discountPaise: 0, benefitPaise: 0, cashDuePaise: 50_000, status: 'COMMITTED' },
            entries: [{ journalId: 'Journal-4', legNo: 1, debitAccount: 'Gateway', creditAccount: 'Clearing',
              amountPaise: 50_000, referenceId: 'Payment-14', postedAt: morning }],
          } }),
          documentFinanceException: async ({ evidenceId, ownerId, nextAction, nextActionAt }) => {
            const entry = { ...dispute, version: 2, status: 'DOCUMENTED' as const,
              followUp: { evidenceId, ownerId, nextAction, nextActionAt } };
            ledger = { ...ledger, version: 2, carriedPaise: 50_000 };
            set({ ledger, exceptions: { items: [entry] } });
            return entry;
          },
          closeReconciliationDay: async () => {
            ledger = { ...ledger, status: 'CLOSED', version: 3 };
            set({ ledger });
            return ledger;
          },
        };
      }
    }
  });
}

function SampleWorkspace({ role, choose, changed }: { role: Role; choose: (next: Role) => void; changed: boolean }) {
  const selector = useRef<HTMLSelectElement>(null);
  useEffect(() => { if (changed) selector.current?.focus(); }, [changed]);
  const [store] = useState(() => sample(role));
  const data = useStore(store);
  return <Workspace data={data} scope={campus} preview controls={<>
    <label className="ops-line">Preview workspace
      <select ref={selector} className="rmz-input" value={role} onChange={event => choose(event.target.value as Role)}>
        {Object.entries(workspaces).map(([key, [name]]) => <option key={key} value={key}>{name}</option>)}
      </select>
    </label>
    <Action tone="secondary" onClick={() => choose(role)}>Reset sample</Action>
  </>} />;
}

export function Preview({ initial = 'site-admin' }: { initial?: Role }) {
  const [scene, setScene] = useState({ role: initial, generation: 0 });
  return <SampleWorkspace key={scene.generation} role={scene.role} changed={scene.generation > 0}
    choose={role => setScene(previous => ({ role, generation: previous.generation + 1 }))} />;
}
