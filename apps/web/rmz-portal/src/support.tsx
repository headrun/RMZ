import { useId, useState } from 'react';
import { ApiError } from '@rmz/api-clients';
import type { Output } from '@rmz/contracts';
import {
  useAcceptItemCustody, useGetItemClaim, useGetWorkplaceItem, useListItemClaims, useListWorkplaceItems, useOfferItemCustody,
  useRecordItemReturn, useReportWorkplaceItem, useReviewItemClaim,
} from '@rmz/query-hooks';
import { Action, Card, CardGrid, Field, ItemList, Status } from '@rmz/web-ui';
import { command, permitted, type Binding, type Props } from './binding';
import { label, localTime, type Desk, type Lobby, type Submit } from './model';
import { formValues } from './forms';
import { usePages } from './paging';

export function HelpDesk({ data, submit }: { data: Lobby; submit: Submit }) {
  const { cases, conversation } = data;
  if (!cases) return data.helpUnavailable ? <Status state="error">Support inbox unavailable. Check the staffed desk.</Status> : null;
  return <Card title="Support inbox" description="Review the conversation before replying or closing the case.">
    {!cases.cases.length && <Status state="empty">No support cases.</Status>}
    <ItemList>{cases.cases.map(item => <div className="ops-stack" key={item.id}>
      <div className="ops-row">
        <strong>{item.subject}</strong>
        <span>{label(item.channel)} · {label(item.state)} · {localTime(item.updatedAt)}</span>
      </div>
      {conversation?.helpCase.id === item.id ? <>
        <ItemList>{conversation.messages.map(message => <div className="ops-line" key={message.id}>
          <strong>{label(message.sender)} · {localTime(message.sentAt)}</strong>
          <p className="ops-copy">{message.body}</p>
        </div>)}</ItemList>
        {data.messagePages}
        {item.state === 'OPEN' && conversation.helpCase.version === item.version &&
          (data.replyToHelpCase || data.resolveHelpCase) && <form className="ops-stack" onSubmit={event => {
            const { value, reset } = formValues(event);
            const common = { id: item.id, expectedVersion: item.version, messageRef: crypto.randomUUID() };
            submit(async () => {
              const receipt = value('intent') === 'resolve'
                ? await data.resolveHelpCase!({ ...common, resolution: value('reply') })
                : await data.replyToHelpCase!({ ...common, body: value('reply') });
              reset();
              return receipt.id + (receipt.state === 'RESOLVED' ? ' · Resolved' : ' · Reply recorded');
            });
          }}>
            <label className="ops-line">Reply or resolution<textarea className="rmz-input" name="reply" required maxLength={1000} /></label>
            <label className="ops-line">After sending<select name="intent" className="rmz-input">
              {data.replyToHelpCase && <option value="reply">Keep open</option>}
              {data.resolveHelpCase && <option value="resolve">Mark resolved</option>}
            </select></label>
            <Action type="submit">Send response</Action>
          </form>}
      </> : data.openHelp && <Action tone="secondary" onClick={() => data.openHelp?.(item.id)}>Read {item.id}</Action>}
    </div>)}</ItemList>
    {data.casePages}
  </Card>;
}

export function ParcelTransfer({ data, row, submit }: {
  data: Desk; row: Desk['parcels']['parcels'][number]; submit: Submit;
}) {
  if (row.state === 'DRAFT' && data.receiveParcelDraft) return <Action onClick={() => submit(async () => {
    const result = await data.receiveParcelDraft!({ id: row.id, expectedVersion: row.version });
    return result.id + ' · ' + label(result.state);
  })}>Confirm receipt of {row.id}</Action>;
  if (row.state !== 'HELD') return null;
  const { custody, id, version } = row;
  if (custody.state === 'OFFERED' && !row.awaitingMe) return <p>Awaiting acceptance by the next operator.</p>;
  if (custody.state === 'OFFERED') return data.acceptParcelHandover && <Action tone="secondary"
    onClick={() => submit(async () => {
      const parcel = await data.acceptParcelHandover!({ id, expectedVersion: version, transferId: custody.transferId });
      return parcel.id + ' · Custody ' + label(parcel.custody.state);
    })}>Accept custody of {id}</Action>;
  if (!row.mine) return <p>Collection and transfer require custody on your current duty.</p>;
  return custody.state === 'ACCEPTED' && data.offerParcelHandover && <details><summary>Transfer {id}</summary>
    <form className="ops-stack" onSubmit={event => {
      const { value } = formValues(event);
      submit(async () => {
        const parcel = await data.offerParcelHandover!({ id, expectedVersion: version, incomingAssignmentId: value('incoming') });
        return parcel.id + ' · Custody ' + label(parcel.custody.state) + '. The next operator must accept.';
      });
    }}>
      <Field name="incoming" label="Incoming duty reference" required />
      <Action type="submit" tone="secondary">Offer transfer of {id}</Action>
    </form>
  </details>;
}

type Live = Props & { submit: Submit };
export function PropertyDesk({ binding, submit }: Live) {
  // A new report changes the property list and expires its previous cursors.
  const [lastReportId, setLastReportId] = useState('');
  const pages = usePages(lastReportId);
  const items = useListWorkplaceItems(pages.input);
  const matchId = useId();
  const lost = items.data?.items.filter(row => row.kind === 'LOST' && row.state === 'REPORTED') ?? [];
  const accept = command(binding, 'acceptItemCustody', useAcceptItemCustody(), 'listWorkplaceItems', 'getWorkplaceItem');
  const offer = command(binding, 'offerItemCustody', useOfferItemCustody(), 'listWorkplaceItems', 'getWorkplaceItem');
  const report = command(binding, 'reportWorkplaceItem', useReportWorkplaceItem(), 'listWorkplaceItems');
  return <CardGrid>
    <Card title="Lost property" description="Accept physical custody before reviewing ownership.">
      {report && <details><summary>Record a found item</summary>
        <form className="ops-stack" onSubmit={event => {
          const { value, reset } = formValues(event);
          const matchedLostReportId = value('matchedLostReportId');
          submit(async () => {
            if (matchedLostReportId && !lost.some(row => row.id === matchedLostReportId)) {
              throw new ApiError('INVALID_INPUT', 'local');
            }
            const row = await report({ kind: 'FOUND', category: value('category'), locationId: value('foundAt'),
              description: value('description'), reportRef: crypto.randomUUID(),
              ...(matchedLostReportId && { matchedLostReportId }) });
            reset();
            setLastReportId(row.id);
            return row.id + ' · ' + label(row.state) + (matchedLostReportId ? ' · Linked to lost report ' + matchedLostReportId : '');
          });
        }}>
          <Field name="category" label="Item category" required maxLength={120} />
          <Field name="foundAt" label="Location reference" required />
          <Field name="description" label="Description" required maxLength={1000} />
          <div className="rmz-field">
            <label htmlFor={matchId}>Match a lost report (optional)</label>
            <div className="rmz-hint" id={matchId + '-hint'}>
              {lost.length ? 'Choose a report from this page. Changing pages clears the match.'
                : 'No lost reports available on this page. You can file without a match.'}
            </div>
            <select className="rmz-input" id={matchId} aria-describedby={matchId + '-hint'} key={pages.input.cursor}
              name="matchedLostReportId" defaultValue="" disabled={!lost.length}>
              <option value="">No match</option>
              {lost.map(row => <option key={row.id} value={row.id}>{row.category} · {row.locationId} · {row.id}</option>)}
            </select>
          </div>
          <Action type="submit">Report item</Action>
        </form>
      </details>}
      {!items.data && <Status state="pending">No verified property list.</Status>}
      {items.data?.items.length === 0 && <Status state="empty">No items here.</Status>}
      <ItemList>{items.data?.items.map(row => <div className="ops-stack" key={row.id}>
        <strong>{row.id} · {row.category} · {label(row.state)}</strong>
        <p>{label(row.kind)} · {row.locationId}</p>
        {row.state === 'TRANSFER_PENDING' && !row.awaitingMe && <p>Awaiting acceptance by the next operator.</p>}
        {row.kind === 'FOUND' && (row.state === 'REPORTED' || (row.state === 'TRANSFER_PENDING' && row.awaitingMe)) && accept &&
          <Action onClick={() => submit(async () => {
            const result = await accept({ id: row.id, expectedVersion: row.version });
            return result.id + ' · ' + label(result.state);
          })}>Accept {row.id}</Action>}
        {row.state === 'HELD' && !row.mine && <p>Custody on your current duty is unconfirmed.</p>}
        {row.state === 'HELD' && row.mine && offer && <form className="ops-stack" onSubmit={event => {
          const { value } = formValues(event);
          submit(async () => {
            const result = await offer({ id: row.id, expectedVersion: row.version, recipientId: value('custodian') });
            return result.id + ' · ' + label(result.state);
          });
        }}>
          <Field label="Incoming custodian" name="custodian" required />
          <Action type="submit" tone="secondary">Offer custody of {row.id}</Action>
        </form>}
      </div>)}</ItemList>
      {pages.controls('property', items.data?.nextCursor)}
    </Card>
    {permitted(binding, 'listItemClaims') && <Claims binding={binding} submit={submit} items={items.data?.items} />}
  </CardGrid>;
}

type Items = Output<'listWorkplaceItems'>['items'];
function Claims({ binding, submit, items }: Live & { items?: Items }) {
  const pages = usePages();
  const claims = useListItemClaims(pages.input);
  const [selected, select] = useState<string>();
  return <Card title="Ownership claims">
    {!claims.data && <Status state="pending">No verified claim list.</Status>}
    {claims.data?.claims.length === 0 && <Status state="empty">No claims here.</Status>}
    <ItemList>{claims.data?.claims.map(row => <div key={row.id} className="ops-stack">
      <strong>{row.id} · {row.itemId} · {label(row.state)}</strong>
      {permitted(binding, 'getItemClaim') && (row.id === selected
        ? <Claim binding={binding} submit={submit} row={row} item={items?.find(item => item.id === row.itemId)} />
        : <Action tone="secondary" onClick={() => select(row.id)}>Inspect {row.id}</Action>)}
    </div>)}</ItemList>
    {pages.controls('claims', claims.data?.nextCursor)}
  </Card>;
}

function Claim({ binding, submit, row, item }: {
  binding: Binding; submit: Submit; row: Output<'listItemClaims'>['claims'][number]; item?: Items[number];
}) {
  const details = useGetItemClaim({ id: row.id });
  const found = useGetWorkplaceItem({ id: row.itemId }, { enabled: permitted(binding, 'getWorkplaceItem') });
  const current = permitted(binding, 'getWorkplaceItem') ? found.data : item;
  const verify = command(binding, 'reviewItemClaim', useReviewItemClaim(), 'listItemClaims', 'getItemClaim');
  const finish = command(binding, 'recordItemReturn', useRecordItemReturn(),
    'listItemClaims', 'getItemClaim', 'listWorkplaceItems', 'getWorkplaceItem');
  const claim = details.data;
  if (!claim || claim.id !== row.id || claim.version !== row.version || claim.itemId !== row.itemId) {
    return <Status state="pending">Verify the latest claim before proceeding.</Status>;
  }
  const held = current?.id === row.itemId && current.state === 'HELD' && item?.mine &&
    item.state === 'HELD' && item.version === current.version;
  return <>
    <p>{claim.ownership} · Evidence {claim.evidenceRef ?? 'not attached'}</p>
    {!held && claim.state !== 'RETURNED' && <Status state="pending">Open the matching item page and confirm custody on this duty before return.</Status>}
    {held && claim.state === 'SUBMITTED' && verify && <form className="ops-stack" onSubmit={event => {
      const { value } = formValues(event);
      submit(async () => {
        const result = await verify({ id: row.id, expectedVersion: row.version, decisionRef: value('decisionRef'),
          decision: value('decision') === 'VERIFY' ? 'VERIFY' : 'DENY' });
        return result.id + ' · ' + label(result.state);
      });
    }}>
      <Field name="decisionRef" label="Ownership check reference" required />
      <label className="ops-line">Decision<select className="rmz-input" name="decision" required defaultValue="">
        <option value="" disabled>Select decision</option><option value="VERIFY">Verify ownership</option>
        <option value="DENY">Deny claim</option></select></label>
      <Action type="submit">Record decision</Action>
    </form>}
    {held && claim.state === 'VERIFIED' && finish && <form className="ops-stack" onSubmit={event => {
      const { value } = formValues(event);
      submit(async () => {
        const result = await finish({ id: row.id, expectedVersion: row.version, expectedItemVersion: current.version,
          receiptRef: value('receipt') });
        return result.id + ' · ' + label(result.state);
      });
    }}>
      <Field name="receipt" label="Signed return receipt" required />
      <Action type="submit">Confirm return</Action>
    </form>}
  </>;
}
