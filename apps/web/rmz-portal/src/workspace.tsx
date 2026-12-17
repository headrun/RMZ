'use client';

import { useRef, useState, type ReactNode } from 'react';
import { ApiError } from '@rmz/api-clients';
import { Action, PortalShell, Status, type StatusState } from '@rmz/web-ui';
import { Publications, Reconciliation } from './business';
import { workspaces, type Panel, type Submit } from './model';
import { Administration, LobbyDesk, Reception, Security } from './operations';

import { PropertyDesk } from './support';
import { CampusEvents } from './campaigns';
import { Alerts, CampusInventory } from './campus';
import { ExportReport } from './reports';
import { type Binding, permitted } from './binding';
import { Receipts } from './audit';

function ConnectedTools({ data, binding, submit }: { data: Panel; binding: Binding; submit: Submit }) {
  const snapshot = 'report' in data ? data.report : undefined;
  const retryReport = 'retryReport' in data ? data.retryReport : undefined;
  return <>
      {data.role === 'site-admin' && <CampusInventory binding={binding} submit={submit} />}
      {data.role === 'reception' && permitted(binding, 'listWorkplaceItems') && <PropertyDesk binding={binding} submit={submit} />}
      {(data.role === 'content' || data.role === 'lobby-manager') && permitted(binding, 'listCampusEvents') &&
        <CampusEvents binding={binding} submit={submit} />}
      {retryReport && <div className="rmz-actions">
        <Status state="error">Report unavailable. The current figures could not be compared.</Status>
        <Action tone="secondary" onClick={() => submit(async () => {
          await retryReport();
          return 'Report refreshed. Check the snapshot time before use.';
        })}>Retry report</Action>
      </div>}
      {snapshot && <ExportReport key={[snapshot.day, snapshot.version, snapshot.result.type,
        snapshot.result.type === 'CONTENT_ENGAGEMENT' ? snapshot.result.publicationId : ''].join('/')}
        binding={binding} report={snapshot} submit={submit} />}
      <Receipts binding={binding} submit={submit} />
    </>;
}

function Outcome({ data, submit }: { data: Panel; submit: Submit }) {
  switch (data.role) {
    case 'site-admin': return 'campusOnly' in data ? <Alerts data={data} submit={submit} /> : <Administration data={data} submit={submit} />;
    case 'lobby-manager': return <LobbyDesk data={data} submit={submit} />;
    case 'reception': return <Reception data={data} submit={submit} />;
    case 'supervisor': return <Security data={data} submit={submit} />;
    case 'content': return <Publications key={data.publication?.id} data={data} submit={submit} />;
    case 'finance': return <Reconciliation data={data} submit={submit} />;
  }
}

type Feedback = { state: StatusState; text: string };
function failure(error: unknown): Feedback {
  if (error instanceof ApiError) {
    if (error.code === 'FORBIDDEN' || error.code === 'UNAUTHENTICATED') {
      return { state: 'denied', text: 'Access changed. Sign in again to check your assignment.' };
    }
    if (error.retry === 'LOOKUP') return { state: 'pending', text: 'Result unknown. Check the original submission before trying again.' };
    if (error.code === 'VERSION_CONFLICT') return { state: 'conflict', text: 'This record changed. Refresh and review it before acting.' };
    return { state: 'error', text: error.message + ' Reference ' + error.correlationId };
  }
  if (error instanceof Error) {
    if (error.message === 'STALE_SLOT') return { state: 'conflict', text: 'This slot changed. Refresh it before editing.' };
    if (error.message === 'BAD_CHOICES') return { state: 'error', text: 'Enter 2 to 12 choices for each question.' };
    if (error.message === 'BAD_WINDOW') return { state: 'error', text: 'The end time must follow the start time.' };
    if (error.message === 'SCAN_MISMATCH') return { state: 'error', text: 'This pass belongs to another visit. Check the selected guest.' };
    if (error.message === 'BAD_CODE') return { state: 'error', text: 'Incorrect pickup code. The parcel remains at the desk.' };
    if (error.message === 'NO_READER' || error.message === 'WRONG_READER') return {
      state: 'error', text: 'No pass read. Present one current QR code or use the staffed reception reader.',
    };
    if (error.message === 'INVALID_PROOF') return {
      state: 'error', text: 'Pass expired or unsuitable for this action. Scan a fresh visitor pass for arrival or an employee pass for collection.',
    };
  }
  return { state: 'pending', text: 'The result could not be verified. Contact the staffed desk before repeating this action.' };
}

export function Workspace({ data, scope, controls, preview, refresh, review, binding }: {
  data: Panel; scope: string; controls?: ReactNode; preview?: boolean; refresh?: () => void;
  binding?: Binding;
  review?: () => Promise<'RESOLVED' | 'PENDING'>;
}) {
  const [feedback, setFeedback] = useState<Feedback>();
  const sending = useRef(false);
  const [title, description] = 'campusOnly' in data
    ? ['Campus operations', 'Manage approved campus alerts and departures for your assigned site.']
    : workspaces[data.role];
  const submit: Submit = run => {
    if (sending.current) return;
    sending.current = true;
    setFeedback({ state: 'loading', text: 'Checking submission…' });
    void run().then(text => setFeedback({ state: 'success', text }), error => {
      setFeedback(failure(error));
    }).finally(() => { sending.current = false; });
  };
  const lock = feedback?.state === 'pending' || feedback?.state === 'denied' || feedback?.state === 'conflict';
  return <PortalShell className="operations" eyebrow={preview ? 'Local preview · Synthetic data' : 'Campus operations'}
    title={title} description={description} scope={scope} actions={controls}>
    {feedback && <Status state={feedback.state}>{feedback.text}</Status>}
    {feedback?.state === 'pending' && review && <Action tone="secondary" onClick={() => {
      if (sending.current) return;
      sending.current = true;
      void review().then(status => {
        if (status === 'RESOLVED') refresh?.();
        else setFeedback({ state: 'pending', text: 'Still unresolved. Ask the staffed desk to review the original operation.' });
      }).catch(() => setFeedback({ state: 'pending', text: 'Status unavailable. Contact the staffed desk.' }))
        .finally(() => { sending.current = false; });
    }}>Check submission status</Action>}
    {feedback?.state === 'conflict' && refresh && <Action tone="secondary" onClick={refresh}>Refresh records</Action>}
    {feedback?.state !== 'denied' && <fieldset disabled={lock || feedback?.state === 'loading'} aria-label={title} className="ops-work">
      <Outcome data={data} submit={submit} />
      {binding && <ConnectedTools data={data} binding={binding} submit={submit} />}
    </fieldset>}
  </PortalShell>;
}
