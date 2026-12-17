import { useId, useState } from 'react';
import type { Input } from '@rmz/contracts';
import {
  useCreateItemClaim, useGetConsentChoices, useGetIdentityOperation, useGetIdentityPrivacy, useGetItemClaim,
  useGetWorkplaceOperation, useListWayfindingLocations, useReportWorkplaceItem,
  useRequestIdentityPrivacy, useSetConsentChoice,
} from '@rmz/query-hooks';
import { Action, Card, Field, Status } from '@rmz/web-ui';
import { Blocked, NotGranted, ReviewPending, useRecorded, type GuestScope } from './access';
import { Waiting } from './connected-services';
import { LostItem, Privacy } from './services';

type Kind = Extract<Input<'requestIdentityPrivacy'>['request']['kind'], 'ERASURE' | 'ACCESS'>;
export type PrivacyHistory = Partial<Record<Kind, string>>;
export type Match = Pick<Input<'createItemClaim'>, 'itemId' | 'evidenceRef'>;
type Scoped = { scope: GuestScope };

function CheckAgain({ refresh }: { refresh: () => Promise<unknown> }) {
  return <Status state="pending">Submission unconfirmed. Please do not send it again.
    <Action tone="secondary" onClick={() => void refresh().catch(() => {})}>Check submission</Action>
  </Status>;
}

function Consent({ scope }: Scoped) {
  const choices = useGetConsentChoices({});
  const change = useRecorded(scope, 'setConsentChoice', useSetConsentChoice());
  const { phase } = change;
  const allowed = scope.can('setConsentChoice', 'getIdentityOperation') && !!scope.journal;
  if (!choices.data) return <Waiting error={choices.error} retry={choices.refetch} />;
  return <>
    <Privacy choices={choices.data.choices} busy={!allowed || choices.isFetching ||
      (phase.state !== 'idle' && phase.state !== 'confirmed')}
      save={input => {
        change.reset();
        void change.submit(input, reply => reply.purposeId === input.id && reply.noticeVersion === input.noticeVersion &&
          reply.decision === input.decision && reply.version > input.expectedVersion);
      }} />
    {(!allowed || phase.state === 'blocked') && <Blocked />}
    {phase.state === 'failed' && <Waiting error={phase.error} />}
    {phase.state === 'unknown' && <IdentityRecovery scope={scope} id={phase.operationId} />}
    {phase.state === 'confirmed' && !choices.isFetching && <Status state="success">Your choice was saved.</Status>}
  </>;
}

const requestName = { ACCESS: 'Data access', ERASURE: 'Data erasure' };

function PrivacyStatus({ id, kind, minimum }: { id: string; kind: Kind; minimum: number }) {
  const status = useGetIdentityPrivacy({ id });
  const record = status.data;
  if (!record) return <Waiting error={status.error} retry={status.refetch} />;
  if (record.requestId !== id || record.version < minimum) return <NotGranted />;
  return <>
    <Status state={record.state === 'COMPLETED' ? 'success' : 'pending'}>
      {{ REQUESTED: 'Request received.', PROCESSING: 'Your request is being processed.',
        RESTRICTED: 'A restriction applies. Contact the privacy team for details.',
        COMPLETED: 'Request completed. Contact the privacy team for your secure result.' }[record.state]}
      {record.pendingAcknowledgements > 0 && <> Awaiting {record.pendingAcknowledgements} acknowledgements.</>}
    </Status>
    <Action tone="secondary" busy={status.isFetching}
      onClick={() => void status.refetch().catch(() => {})}>Refresh {requestName[kind].toLowerCase()} status</Action>
  </>;
}

function IdentityRecovery({ scope, id, kind }: Scoped & { id: string; kind?: Kind }) {
  const operation = useGetIdentityOperation({ id });
  const result = operation.data;
  return <>
    {result?.operationId === id && result.state === 'COMMITTED' && result.resultRef
      ? kind ? <PrivacyStatus id={result.resultRef} kind={kind} minimum={result.version} />
        : <Status state="success">Your choice was recorded. Check your current choices before making changes.</Status>
      : <CheckAgain refresh={operation.refetch} />}
    <ReviewPending scope={scope} />
  </>;
}

function PrivacyRequest({ scope, kind, id }: Scoped & { kind: Kind; id?: string }) {
  const [confirm, setConfirm] = useState(false);
  const { phase, submit } = useRecorded(scope, 'requestIdentityPrivacy', useRequestIdentityPrivacy());
  const erasure = kind === 'ERASURE';
  function content() {
    if (id) return <PrivacyStatus id={id} kind={kind} minimum={1} />;
    if (!scope.can('requestIdentityPrivacy', 'getIdentityOperation')) return <NotGranted />;
    if (!scope.journal || phase.state === 'blocked') return <Blocked />;
    if (phase.state === 'failed') return <Waiting error={phase.error} />;
    if (phase.state === 'unknown') return <IdentityRecovery scope={scope} id={phase.operationId} kind={kind} />;
    if (phase.state === 'confirmed') return <PrivacyStatus id={phase.result.requestId} kind={kind} minimum={phase.result.version} />;
    if (erasure && !confirm) return <Action tone="secondary" onClick={() => setConfirm(true)}>Request erasure</Action>;
    return <div className="visit-controls">
      <Action tone={erasure ? 'danger' : 'primary'} busy={phase.state === 'saving'}
        onClick={() => void submit({ request: { kind } })}>{erasure ? 'Confirm erasure request' : 'Request data access'}</Action>
      {erasure && <Action tone="secondary" disabled={phase.state === 'saving'} onClick={() => setConfirm(false)}>Cancel</Action>}
    </div>;
  }
  return <Card title={requestName[kind]} description={erasure
    ? 'Ask the privacy team to erase eligible data. Some records may need to be retained.'
    : 'Request a copy of the personal data held about you.'}>{content()}</Card>;
}

export function LivePrivacy({ scope, history }: Scoped & { history?: PrivacyHistory }) {
  return <div className="visit-flow">
    {scope.can('getConsentChoices') && <Consent scope={scope} />}
    {scope.can('getIdentityPrivacy') ? <>
      <PrivacyRequest scope={scope} kind="ACCESS" id={history?.ACCESS} />
      <PrivacyRequest scope={scope} kind="ERASURE" id={history?.ERASURE} />
    </> : <NotGranted />}
  </div>;
}

function ClaimStatus({ id, itemId, minimum = 1 }: { id: string; itemId?: string; minimum?: number }) {
  const claim = useGetItemClaim({ id });
  const record = claim.data;
  if (!record) return <Waiting error={claim.error} retry={claim.refetch} />;
  if (record.id !== id || (itemId && record.itemId !== itemId) || record.version < minimum) return <NotGranted />;
  return <Card title="Lost item claim">
    <Status state={record.state === 'SUBMITTED' ? 'pending' : record.state === 'DENIED' ? 'denied' : 'success'}>
      {{ SUBMITTED: 'Waiting for reception to review your claim.', VERIFIED: 'Verified. Ask reception about collection.',
        RETURNED: 'This item has been returned.', DENIED: 'This claim was declined. Speak to reception for help.' }[record.state]}
    </Status>
    <Action tone="secondary" busy={claim.isFetching} onClick={() => void claim.refetch().catch(() => {})}>Refresh claim</Action>
  </Card>;
}

function ReportReceipt() {
  return <Status state="success">Report recorded. Ask reception to check for a match.</Status>;
}

function WorkplaceRecovery({ scope, id, itemId }: Scoped & { id: string; itemId?: string }) {
  const lookup = useGetWorkplaceOperation({ id });
  const result = lookup.data?.result;
  return <>
    {result?.state === 'COMMITTED' ? itemId
      ? <ClaimStatus id={result.recordId} itemId={itemId} minimum={result.version} />
      : <ReportReceipt /> : <CheckAgain refresh={lookup.refetch} />}
    <ReviewPending scope={scope} />
  </>;
}

function NewClaim({ scope, match }: Scoped & { match: Match }) {
  const { phase, submit } = useRecorded(scope, 'createItemClaim', useCreateItemClaim());
  if (!scope.journal || phase.state === 'blocked') return <Blocked />;
  if (phase.state === 'failed') return <Waiting error={phase.error} />;
  if (phase.state === 'unknown') return <WorkplaceRecovery scope={scope} id={phase.operationId} itemId={match.itemId} />;
  if (phase.state === 'confirmed') return <ClaimStatus id={phase.result.id} itemId={match.itemId} minimum={phase.result.version} />;
  return <Card title="Claim a matched item" description="Reception will check your description before arranging collection.">
    <form className="visit-flow" onSubmit={event => {
      event.preventDefault();
      const ownership = new FormData(event.currentTarget).get('ownership')?.toString().trim();
      if (ownership) void submit({ itemId: match.itemId, ownership, evidenceRef: match.evidenceRef },
        record => record.itemId === match.itemId && record.state === 'SUBMITTED');
    }}>
      <Field name="ownership" label="How can reception identify your item?" required maxLength={1000}
        pattern=".*\S.*" autoComplete="off" hint="Describe a unique feature. Omit personal details and ID numbers." />
      <Action type="submit" busy={phase.state === 'saving'}>Submit claim</Action>
    </form>
  </Card>;
}

function LostReport({ scope }: Scoped) {
  const [pages, setPages] = useState<string[]>([]);
  const selectId = useId();
  const locations = useListWayfindingLocations({ buildingId: scope.resource, cursor: pages.at(-1) });
  const { phase, submit } = useRecorded(scope, 'reportWorkplaceItem', useReportWorkplaceItem());
  if (phase.state === 'blocked') return <Blocked />;
  if (phase.state === 'failed') return <Waiting error={phase.error} />;
  if (phase.state === 'unknown') return <WorkplaceRecovery scope={scope} id={phase.operationId} />;
  if (phase.state === 'confirmed') return <ReportReceipt />;
  const page = locations.data;
  const options = page?.locations.filter(location => location.buildingId === scope.resource);
  const next = page?.nextCursor;
  const picker = <>
    {!page ? <Waiting error={locations.error} retry={locations.refetch} /> : <div className="rmz-field">
      <label htmlFor={selectId}>Where did you last see the item?</label>
      <select key={page.mapVersion} id={selectId} className="rmz-input" name="locationId" required defaultValue="">
        <option value="" disabled>Choose a location</option>
        {options?.map(item => <option key={item.id} value={item.id}>{item.label} · {item.floorId}</option>)}
      </select>
      {!options?.length && <Status state="empty">No available locations on this page. Ask reception if needed.</Status>}
    </div>}
    <div className="visit-controls">
      {!!pages.length && <Action type="button" tone="secondary" disabled={phase.state === 'saving'}
        onClick={() => setPages(pages.slice(0, -1))}>Previous locations</Action>}
      {next && !pages.includes(next) && <Action type="button" tone="secondary" disabled={phase.state === 'saving'}
        onClick={() => setPages([...pages, next])}>More locations</Action>}
    </div>
  </>;
  return <LostItem picker={picker} busy={phase.state === 'saving' || locations.isFetching}
    disabled={!options?.length} report={(category, description, locationId) => {
      if (!locationId || !options?.some(location => location.id === locationId)) return;
      void submit({ reportRef: crypto.randomUUID(), kind: 'LOST', locationId, category, description },
        item => item.locationId === locationId && item.category === category && item.kind === 'LOST' && item.state === 'REPORTED');
    }} />;
}

export function WorkplaceSupport({ scope, match, claimId }: Scoped & { match?: Match; claimId?: string }) {
  return <>
    <ReviewPending scope={scope} />
    {claimId && scope.can('getItemClaim') ? <ClaimStatus id={claimId} />
      : match && scope.can('createItemClaim', 'getItemClaim', 'getWorkplaceOperation') && <NewClaim scope={scope} match={match} />}
    {scope.can('listWayfindingLocations', 'reportWorkplaceItem', 'getWorkplaceOperation')
      ? scope.journal ? <LostReport scope={scope} /> : <Blocked /> : <NotGranted />}
  </>;
}
