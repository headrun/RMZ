'use client';

import { useCallback, useId, useLayoutEffect, useRef, useState } from 'react';
import { createStore, useStore } from 'zustand';

import { ConnectedPortal } from '../../../apps/web/rmz-portal/src/live';
import { permitted, type Binding } from '../../../apps/web/rmz-portal/src/binding';
import { workspaces } from '../../../apps/web/rmz-portal/src/model';
import { Action, PortalShell, Status, webTheme } from '../../../packages/web-ui/src';
import { PilotBoundary } from '../client/boundary';
import type { PilotSession } from '../client';
import { assignments, openAssignment, type Workspace } from './admin/access';
import { ImportReviews } from './admin/import-reviews';
import { StaffDuties } from './admin/staff';

type Access = { session: PilotSession; signOut: () => Promise<void> };

function PilotReference({ binding }: { binding: Binding }) {
  const { role, authority, journal } = binding;
  const note = role === 'lobby-manager' && journal && permitted(binding, 'assignServiceRequest')
    ? <>To assign a repair, enter <strong>pilot-facilities</strong> as the assignee.</>
    : role === 'reception' && journal && permitted(binding, 'logParcel')
      ? <>For the employee reference, use the <strong>Parcel recipient ID</strong> from Customer → Me.
        The desk reference is <strong>{authority.resource}</strong>.
        Use <strong>pilot-employee</strong> only for the sample employee. Never enter a name or email address.
        {binding.reader && permitted(binding, 'validateCampusPass') &&
          ' Choose one current Visitor QR image for check-in or an employee QR image for collection. Images are read on this device.'}
        {permitted(binding, 'offerParcelHandover') && <> Offer a parcel to <strong>shift-reception-b</strong> in Front Office.</>}
        {permitted(binding, 'offerItemCustody') && <> For lost property, the incoming custodian is <strong>pilot-reception-b</strong>.</>}</>
      : role === 'finance' && permitted(binding, 'getPartnerTerms')
        ? <>Use <strong>outlet-a</strong> or <strong>organiser-a</strong> to review a partner account.</>
        : null;
  const reports = role === 'content' && !permitted(binding, 'getScopedReport')
    ? 'Engagement analytics are unavailable. Open an eligible survey to check its results.'
    : permitted(binding, 'getScopedReport') && (role === 'finance'
      ? 'The pilot ledger includes simulated payments. Check the snapshot time before reconciling.'
      : role === 'supervisor' && 'Gate coverage and shifts are simulated. Check the latest incident and patrol records.');
  return (note || reports) && <div className="rmz-container rmz-hint" style={{ paddingBottom: 'var(--rmz-space-lg)' }}>
    {note}{reports && <> {reports}</>}
  </div>;
}

function AssignedWorkspace({ session, signOut, actor, retry }: Access & {
  actor: ReturnType<typeof assignments>[number]; retry: () => void;
}) {
  const [workspace, show] = useState<Workspace | null>();
  useLayoutEffect(() => {
    const current = new AbortController();
    const retire = () => current.abort();
    session.signal.addEventListener('abort', retire, { once: true });
    // Strict Mode may immediately retire the first render. Do not initialise
    // its client, journal or queries if a new instance already owns this view.
    queueMicrotask(() => {
      if (current.signal.aborted) return;
      void openAssignment(session, actor, current.signal, signOut, retry).then(
        next => { if (!current.signal.aborted) show(next); },
        () => { if (!current.signal.aborted) show(null); },
      );
    });
    return () => {
      session.signal.removeEventListener('abort', retire);
      retire();
    };
  }, [session, actor, signOut, retry]);
  if (!workspace) return <PortalShell title={workspaces[actor.role][0]} eyebrow="Campus operations">
    {workspace === undefined ? <Status state="loading">Checking your assignment and pending submissions…</Status> : <>
      <Status state="denied">This workspace could not be verified. Check your duty and sign in again.</Status>
      <Action onClick={retry}>Check assignment</Action>
    </>}
  </PortalShell>;

  const { binding, recovery } = workspace;
  const blocked = recovery === 'pending' || recovery === 'unavailable';
  return <>
    <PilotReference binding={binding} />
    {recovery !== 'clear' && <div className="rmz-container rmz-actions" style={{ paddingBlock: 'var(--rmz-space-md)' }}>
      <Status state={blocked ? 'pending' : 'success'}>
        {recovery === 'resolved' && 'Previous submission reconciled. Check the updated records before continuing.'}
        {recovery === 'pending' && 'A previous submission is unresolved. Changes are paused. Ask the staffed desk to review it.'}
        {recovery === 'unavailable' && 'Secure submission storage is unavailable. Changes are paused. Contact the staffed desk.'}
      </Status>
      {blocked && <Action onClick={retry}>{recovery === 'pending' ? 'Check submission status' : 'Retry secure storage'}</Action>}
    </div>}
    <ConnectedPortal binding={binding} siteTools={actor.role === 'site-admin' && binding.journal && <>
      {actor.resource === actor.tenant && !actor.shiftId && permitted(binding, 'decideVerification') &&
        session.listImportReviews && session.acceptImportReview && <ImportReviews session={session} binding={binding} />}
      {session.staffEnabled && session.staff && <StaffDuties session={session} access={session.staff} />}
    </>} />
  </>;
}

function Administration({ session, signOut }: Access) {
  const [selection] = useState(() => createStore(() => ({ index: 0, generation: 0 })));
  const { index, generation } = useStore(selection);
  const selector = useRef<HTMLSelectElement>(null);
  const hint = useId();
  const retry = useCallback(() => {
    selector.current?.focus();
    selection.setState(current => ({ generation: current.generation + 1 }));
  }, [selection]);
  const roles = assignments(session);
  const actor = roles[index];
  if (!actor) return <PortalShell title="Campus operations">
    <Status state="denied">No verified administration assignment. Sign in again or contact your pilot administrator.</Status>
  </PortalShell>;
  const open = (next: number) => {
    if (roles[next]) selection.setState({ index: next, generation: generation + 1 });
  };
  return <div className="rmz-shell" style={webTheme}>
    <div className="rmz-container rmz-header-row">
      <label className="rmz-actions">
        <strong>Workspace</strong>
        <select ref={selector} aria-describedby={hint} className="rmz-input" style={{ width: 'auto' }} value={index}
          onChange={event => open(Number(event.currentTarget.value))}>
          {roles.map(({ grantId, role, resource }, i) => <option key={grantId} value={i}>
            {workspaces[role][0]}{roles.some((other, j) => j !== i && other.role === role) ? ' · ' + resource : ''}
          </option>)}
        </select>
      </label>
      <span id={hint} className="rmz-hint">Changing workspace clears unsaved forms.</span>
    </div>
    <AssignedWorkspace key={generation} actor={actor} session={session} signOut={signOut} retry={retry} />
  </div>;
}

export default function Admin() {
  return <PilotBoundary portal="admin">
    {(session, signOut) => <Administration key={session.sessionId} session={session} signOut={signOut} />}
  </PilotBoundary>;
}
