'use client';

import type { Authority } from '@rmz/contracts';
import { useLayoutEffect, useState } from 'react';
import { createStore, useStore } from 'zustand';

import { bindPartner, PartnerPortal, type Binding } from '../../../apps/web/partner-portal/src/connected';
import type { BrowserJournal } from '../../../packages/api-clients/src/browser-journal';
import { ApiError, type ApiClient } from '../../../packages/api-clients/src';
import { Action, PortalShell, Status } from '../../../packages/web-ui/src';
import type { PilotSession } from '../client';
import { PilotBoundary } from '../client/boundary';
import { isNamedStaff } from '../mobile/duty/grants';
import { pilotReader } from '../mobile/duty/reader';
import { staffSlots } from '../staff/contracts';
import { OutletCode } from './visitor/outlet-qr';

// The writer grants one active assignment to a named staff member. Only
// the tester may choose between the pilot's two practice assignments.
function assignments(session: PilotSession) {
  const grants = session.authorities;
  if (session.portal !== 'partner' || session.signal.aborted || !(Date.parse(session.expiresAt) > Date.now()) ||
      new Set(grants.map(grant => grant.role)).size !== grants.length) return [];
  for (const grant of grants) {
    const { role, resource, principal, grantId, shiftId } = grant;
    const slot = staffSlots.find(row => row.portal === 'partner' && row.role === role && row.resource === resource);
    if (!slot || grant.tenant !== 'headrun' || grant.campus !== 'headrun-pilot' || grant.sessionId !== session.sessionId ||
        !Number.isSafeInteger(grant.grantVersion) || grant.grantVersion < 1 || !grant.permissions.length) return [];
    if (grants.length === 1 && isNamedStaff(grant)) continue;
    if (principal !== 'pilot-' + role || shiftId !== 'shift-' + role || grantId !== slot.slotId) return [];
  }
  return [...grants].sort((a, b) => Number(b.role === 'outlet') - Number(a.role === 'outlet'));
}

function Assignment({ session, grant, retry }: { session: PilotSession; grant: Authority; retry: () => void }) {
  const [workspace, show] = useState<Binding | 'pending' | 'blocked'>();
  useLayoutEffect(() => {
    const scope = new AbortController();
    let api: ApiClient | undefined;
    let journal: BrowserJournal | undefined;
    let binding: Binding | undefined;
    function retire() {
      if (scope.signal.aborted) return;
      scope.abort();
      if (binding) binding.session.close();
      else api?.close();
      journal?.close();
    }
    async function open() {
      if (scope.signal.aborted || session.signal.aborted) return;
      if (!await session.revalidate(scope.signal) || !assignments(session).includes(grant)) throw new Error();
      if (scope.signal.aborted) return;
      api = session.createClient(grant);
      journal = await session.journal(grant, api);
      if (scope.signal.aborted) {
        journal.close();
        return;
      }
      const pending = await journal.partner();
      if (scope.signal.aborted) return;
      const main = { id: 'door-a', label: 'Main entrance' };
      const garden = { id: 'door-b', label: 'Garden entrance' };
      const door = session.eventEntrance === garden.id ? garden : main;
      const reader = grant.role === 'organiser' ? pilotReader() : undefined;
      const scan = reader?.scan;
      binding = bindPartner({
        grant, api, journal: pending, campus: 'Headrun pilot',
        name: grant.role === 'outlet' ? 'Courtyard Café' : 'Campus events',
        pilot: { ticketPricePaise: 15_000 },
        scanner: scan && {
          venueId: 'courtyard', door,
          async read(signal) {
            const active = AbortSignal.any([signal, scope.signal]);
            try {
              const proof = await scan(door.id, active);
              active.throwIfAborted();
              if (!await session.revalidate(active)) throw new Error();
              active.throwIfAborted();
              return proof.presentationRef;
            } finally {
              await reader.drain();
            }
          },
        },
        venues: grant.role === 'organiser' ? [
          { id: 'courtyard', label: 'Courtyard', maxCapacity: 500, doors: session.eventEntrance ? [main, garden] : [main] },
        ] : undefined,
      });
      if (!binding) throw new Error();
      show(binding);
    }
    session.signal.addEventListener('abort', retire, { once: true });
    // Let an immediate Strict Mode cleanup retire the scope before doing I/O.
    void Promise.resolve().then(open).catch(error => {
      if (scope.signal.aborted) return;
      retire();
      show(error instanceof ApiError && error.code === 'UNKNOWN_OUTCOME' ? 'pending' : 'blocked');
    });
    return () => {
      session.signal.removeEventListener('abort', retire);
      retire();
    };
  }, [session, grant]);

  if (typeof workspace === 'object') return <>
    <PartnerPortal partner={workspace} />
    {workspace.role === 'outlet' && workspace.onShift && workspace.can('listOutletOrders') &&
      <OutletCode campus={grant.campus} outlet={workspace.id} />}
  </>;
  return <PortalShell title="Partner portal">
    {!workspace ? <Status state="loading">Checking your assignment and earlier submissions…</Status> : <>
      {workspace === 'pending' ?
        <Status state="pending">An earlier submission needs review. Ask the pilot team to check it before continuing.</Status> :
        <Status state="locked">We couldn’t verify this assignment or its secure storage. Check your connection or contact the pilot team.</Status>}
      <Action onClick={retry}>Check again</Action>
    </>}
  </PortalShell>;
}

function PartnerWorkspaces({ session }: { session: PilotSession }) {
  const [selection] = useState(() => createStore(() => ({ index: 0, generation: 0 })));
  const { index, generation } = useStore(selection);
  const choices = assignments(session);
  const grant = choices[index];
  if (!grant) return <PortalShell title="Partner portal">
    <Status state="denied">No verified partner assignment. Contact your pilot administrator.</Status>
  </PortalShell>;
  const open = (next: number) => selection.setState({ index: next, generation: generation + 1 });
  return <>
    {choices.length > 1 && <div className="rmz-container rmz-header-row">
      <nav className="rmz-actions" aria-label="Partner assignment">
        {choices.map((choice, i) => <Action key={choice.grantId} aria-pressed={i === index}
          tone={i === index ? 'primary' : 'secondary'} onClick={() => { if (i !== index) open(i); }}>
          {choice.role === 'outlet' ? 'Outlet' : 'Event organiser'}
        </Action>)}
      </nav>
      <span className="rmz-hint">Changing assignments clears unsaved forms. All payments and payouts use test data.</span>
    </div>}
    <Assignment key={generation} session={session} grant={grant} retry={() => open(index)} />
  </>;
}

export default function Partner() {
  return <PilotBoundary portal="partner">
    {session => <PartnerWorkspaces key={session.sessionId} session={session} />}
  </PilotBoundary>;
}
