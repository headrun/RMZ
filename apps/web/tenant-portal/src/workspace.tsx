'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { createStore, useStore } from 'zustand';
import { Action, PortalShell, Status } from '@rmz/web-ui';
import { type Batch, type Person, type Portal } from './model';
import { Onboarding } from './onboarding';
import { Company } from './company';
import { Departures } from './departures';

const views = {
  onboarding: ['Onboarding', 'Welcome your team', 'Review employee details before inviting people to campus.'],
  settings: ['Company settings', 'Company settings', 'Manage shared parking, visitor access and employee benefits.'],
  departures: ['Departures', 'Employee departures', 'End selected employment access and follow up on outstanding work.'],
} as const;
type View = keyof typeof views;
export type TenantRecovery = {
  recoverSubmission?: () => void;
  recoveryNotice?: ReactNode;
  acknowledgeImport?: () => Promise<void>;
};

export function Workspace({ employeeLogin, recoverSubmission, recoveryNotice, acknowledgeImport, ...portal }:
  Portal & TenantRecovery & { employeeLogin?: (people: readonly Person[]) => ReactNode }) {
  const { assignment, sample, roster } = portal;
  // Only the authenticated pilot supplies a verified recovery batch at startup.
  // Roster refreshes in the same session must not open it a second time.
  const [opening, setOpening] = useState(() => assignment.pilot && !sample ? assignment.importRef : undefined);
  const [unconfirmed, setUnconfirmed] = useState<{ ending?: string }>();
  const check = useRef<HTMLButtonElement>(null);
  const warning = useId();
  const [latest, setLatest] = useState<Batch>();
  const [ui] = useState(() => createStore<{ view: View; visited: Set<View>; ended: Set<string> }>(() =>
    ({ view: 'onboarding', visited: new Set(['onboarding']), ended: new Set() })));
  const { view, visited, ended } = useStore(ui);
  const active = assignment.people.filter(person => !ended.has(person.id));
  const heading = useRef<HTMLDivElement>(null);
  const previous = useRef<View>(view);

  useEffect(() => {
    if (unconfirmed) {
      check.current?.focus();
      return;
    }
    if (opening) {
      if (window.location.hash && window.location.hash !== '#onboarding') {
        window.history.replaceState(window.history.state, '', '#onboarding');
      }
      return;
    }
    function navigate() {
      const route = window.location.hash.slice(1);
      if (route && !Object.hasOwn(views, route)) return;
      const next = (route || 'onboarding') as View;
      ui.setState(s => ({ view: next, visited: new Set(s.visited).add(next) }));
    }
    navigate();
    window.addEventListener('hashchange', navigate);
    return () => window.removeEventListener('hashchange', navigate);
  }, [ui, opening, unconfirmed]);
  useEffect(() => {
    if (previous.current === view) return;
    previous.current = view;
    const target = heading.current?.closest('main')?.querySelector('h1');
    if (target) {
      target.tabIndex = -1;
      target.focus();
    }
  }, [view]);

  if (unconfirmed) return <PortalShell eyebrow="Tenant administration" title="Check the last submission">
    <Status state="locked" id={warning}>We couldn’t verify the last submission. Do not send it again.
      Check its status to recover the batch or request help from campus support.
      {unconfirmed.ending && <> Reference ending in <strong>{unconfirmed.ending}</strong>.</>}
    </Status>
    <div><Action ref={check} aria-describedby={warning} disabled={!recoverSubmission}
      onClick={() => recoverSubmission?.()}>Check original status</Action></div>
  </PortalShell>;

  return <PortalShell title={views[view][1]} className="tenant" description={views[view][2]}
    scope={!opening && <><strong>{assignment.company}</strong><span>{assignment.location} · {assignment.team}</span>
      {sample && <span className="tenant-preview">Synthetic preview</span>}</>}
    nav={opening ? undefined : Object.entries(views).map(([id, [label]]) => ({ label, href: '#' + id, current: id === view }))}
    eyebrow="Tenant administration">
    {!opening && recoveryNotice}
    {!opening && assignment.pilot && <p className="rmz-hint">
      {assignment.approvedDomain ? <>Enrol approved <strong>@{assignment.approvedDomain}</strong> employees.
        Use <strong>@example.invalid</strong> for practice.</> :
        <>Use fictional details and <strong>@example.invalid</strong> addresses only.</>}
      {' '}Pilot invitations stay in the test queue. No external delivery.</p>}
    {!opening && roster && portal.can('offboardEmployee') && portal.can('getEmployeeDeparture') && <div className="tenant-row">
      {roster.state === 'loading' ? <Status state="loading">Checking the active roster…</Status>
        : roster.state === 'error' ? <Status state="error">Roster unavailable. Refresh before acting on an employee.</Status>
          : <span role="status">{active.length.toLocaleString('en-IN')} active {active.length === 1 ? 'employee' : 'employees'}</span>}
      <Action tone="secondary" busy={roster.state === 'loading'} onClick={roster.refresh}>Refresh roster</Action>
    </div>}
    <div hidden={view !== 'onboarding'} ref={heading}><Onboarding {...portal} assignment={{ ...assignment, people: active }}
      opening={opening} acknowledgeImport={acknowledgeImport} onOpened={() => setOpening(undefined)}
      onUnconfirmed={recoverSubmission ? ending => setUnconfirmed({ ending }) : undefined}
      onCommitted={batch => { setLatest(batch); roster?.refresh(); }}
      employeeLogin={!opening && view === 'onboarding' ? employeeLogin?.(active) : undefined} /></div>
    {visited.has('settings') && <div hidden={view !== 'settings'}>
      <Company {...portal} ended={ended} />
    </div>}
    {visited.has('departures') && <div hidden={view !== 'departures'}>
      <Departures {...portal} latest={latest} onDenied={id => ui.setState(s => ({ ended: new Set(s.ended).add(id) }))} />
    </div>}
  </PortalShell>;
}

