import { useState } from 'react';
import { operations, type Output } from '@rmz/contracts';
import { Action, Card, CardGrid, Detail, Field, ItemList, Status } from '@rmz/web-ui';
import { type Finance, type Submit, currency, instant, label, localTime } from './model';
import { formValues } from './forms';

type Props = { data: Finance; submit: Submit };
type Payout = Output<'getPartnerPayouts'>['items'][number];

export function PaymentTrail({ data, obligationId, payoutId }: { data: Finance; obligationId: string; payoutId?: string }) {
  const trace = data.trace;
  if (!trace || data.tracePayout !== payoutId || trace.obligation.obligationId !== obligationId) {
    return data.selectTrace && <Action tone="secondary" onClick={() => data.selectTrace?.(obligationId, payoutId)}>
      {payoutId ? 'Trace payout ' + payoutId : 'Trace payment'}
    </Action>;
  }
  const { obligation, entries } = trace;
  const attempt = obligation.latestAttempt;
  return <details open><summary>Ledger entries for {obligationId}</summary>
    <p>{label(obligation.sourceType)} · {obligation.sourceId} · {label(obligation.status)}</p>
    <Detail items={[
      { label: 'Gross price', value: currency(obligation.grossPaise) },
      { label: 'Discount', value: currency(obligation.discountPaise) },
      { label: 'Benefit funding', value: currency(obligation.benefitPaise) },
      { label: 'Cash due', value: currency(obligation.cashDuePaise) },
      { label: 'Receipt', value: obligation.receiptId ?? 'Unavailable' },
      { label: 'Latest attempt', value: attempt
        ? [attempt.attemptId, label(attempt.method), currency(attempt.amountPaise), label(attempt.status)].join(' · ')
        : 'None recorded' },
    ]} />
    {!entries.length && <Status state="empty">No ledger entries on this page.</Status>}
    <ItemList>{entries.map(entry => <div className="ops-line" key={entry.journalId + '-' + entry.legNo}>
      <strong>{entry.referenceId} · {currency(entry.amountPaise)}</strong>
      <p>{entry.debitAccount} to {entry.creditAccount}</p>
      <p className="ops-muted">{entry.journalId} · Entry {entry.legNo} · {localTime(entry.postedAt)}</p>
      {entry.reverses && <p>Reverses {entry.reverses.journalId} · Entry {entry.reverses.legNo}</p>}
    </div>)}</ItemList>
    {data.tracePages}
  </details>;
}

export function PartnerFinance({ data, submit }: Props) {
  const [refund, checked] = useState<Output<'getRefund'>>();
  const [invalid, warn] = useState(false);
  const { terms, partner } = data;
  return <>
    <CardGrid>
      {data.selectPartner && <Card title="Partner accounts" description="Look up the partner from the approved settlement register.">
        <form className="ops-stack" onSubmit={event => {
          const { value } = formValues(event);
          const result = operations.getPartnerPayouts.input.safeParse({ id: value('partner') });
          warn(!result.success);
          if (result.success) data.selectPartner?.(result.data.id);
        }}>
          <Field name="partner" label="Partner reference" required error={invalid ? 'Enter a valid reference.' : undefined} />
          <Action type="submit" tone="secondary">Open account</Action>
        </form>
        {data.accountError && <Status state="denied">No verified partner records. Check the assignment.</Status>}
        {partner && <strong>Selected partner · {partner}</strong>}
        {terms && <Detail items={[
          { label: 'Current terms', value: terms.termsId + ' · Version ' + terms.version },
          { label: 'Partner share', value: (terms.partnerShareBps / 100).toFixed(2) + '%' },
          { label: 'Due', value: label(terms.dueBasis) + ' + ' + terms.delayDays + ' days' },
          { label: 'Effective', value: localTime(terms.effectiveAt) },
        ]} />}
        {terms && data.setPartnerTerms && <details key={terms.termsId}>
          <summary>Apply approved terms</summary>
          <form className="ops-stack" onSubmit={event => {
            const { value, reset } = formValues(event);
            submit(async () => {
              const changed = await data.setPartnerTerms!({ id: terms.partnerId, expectedVersion: terms.version,
                approvalId: value('approval'), rulesId: value('rules'), partnerKind: terms.partnerKind,
                partnerShareBps: Number(value('share')), delayDays: Number(value('delay')),
                dueBasis: value('basis') === 'POST_EVENT' ? 'POST_EVENT' : 'FULFILMENT',
                effectiveAt: instant(value('effective')) });
              reset();
              return changed.termsId + ' · Terms version ' + changed.version + ' effective ' + localTime(changed.effectiveAt);
            });
          }}>
            <Field name="approval" label="Approval reference" required />
            <Field name="rules" label="Rules reference" required />
            <Field name="share" label="Partner share in basis points" type="number" min={0} max={10000}
              required defaultValue={terms.partnerShareBps} hint="100 basis points is 1%." />
            <label className="ops-line">Due basis<select className="rmz-input" name="basis" defaultValue={terms.dueBasis}>
              <option value="FULFILMENT">Fulfilment</option>
              {terms.partnerKind === 'ORGANISER' && <option value="POST_EVENT">Post event</option>}
            </select></label>
            <Field name="delay" label="Delay in days" type="number" min={0} required defaultValue={terms.delayDays} />
            <Field name="effective" label="Effective from (IST)" type="datetime-local" required />
            <Action type="submit">Confirm approved terms</Action>
          </form>
        </details>}
      </Card>}
      {data.getRefund && <Card title="Refund audit" description="Check the existing adjustment before taking any further action.">
        <form className="ops-stack" onSubmit={event => {
          const { value } = formValues(event);
          checked(undefined);
          submit(async () => {
            const id = value('refund');
            const result = await data.getRefund!({ id });
            if (result.refundId !== id) throw new Error('UNVERIFIED');
            checked(result);
            return id + ' · ' + label(result.status);
          });
        }}>
          <Field label="Refund reference" name="refund" required />
          <Action type="submit" tone="secondary">Check refund</Action>
        </form>
        {refund && <Detail items={[
          { label: 'Refund', value: refund.refundId + ' · ' + label(refund.status) },
          { label: 'Obligation', value: refund.obligationId }, { label: 'Adjustment', value: refund.adjustmentId },
          { label: 'Cash', value: currency(refund.cashPaise) }, { label: 'Benefits', value: currency(refund.benefitPaise) },
          { label: 'Points restored', value: refund.pointsRestored }, { label: 'Points reversed', value: refund.pointsReversed },
        ]} />}
      </Card>}
    </CardGrid>
    {data.payouts && partner && <Card title={'Partner payouts · ' + partner} description="A transfer instruction is separate from bank settlement.">
      {!data.payouts.items.length && <Status state="empty">No payouts found.</Status>}
      <ItemList>{data.payouts.items.map(row => <Settlement key={partner + '-' + row.payoutId} row={row} data={data} submit={submit} />)}</ItemList>
      {data.payoutPages}
    </Card>}
  </>;
}

function Settlement({ row, data, submit }: Props & { row: Payout }) {
  const [dispute, record] = useState<Output<'openPayoutDispute'>>();
  const [terms, showTerms] = useState<Output<'getPartnerTerms'>>();
  const remaining = row.payablePaise - row.heldPaise - row.instructedPaise;
  return <div className="ops-stack">
    <strong>{row.payoutId} · {row.obligationId} · Due {localTime(row.dueAt)}</strong>
    <PaymentTrail data={data} obligationId={row.obligationId} payoutId={row.payoutId} />
    <Detail items={[{ label: 'Payable', value: currency(row.payablePaise) }, { label: 'Held', value: currency(row.heldPaise) },
      { label: 'Available to instruct', value: currency(remaining) }, { label: 'Instructed', value: currency(row.instructedPaise) },
      { label: 'Settled', value: currency(row.settledPaise) }, { label: 'Settled at', value: row.settledAt ? localTime(row.settledAt) : 'Unconfirmed' }]} />
    {terms ? <p>{terms.termsId} · Sale terms version {terms.version} · {(terms.partnerShareBps / 100).toFixed(2)}%
      · {label(terms.dueBasis)} + {terms.delayDays} days · {terms.rulesId}</p>
      : data.getPartnerTerms && <Action tone="secondary" onClick={() => submit(async () => {
        const result = await data.getPartnerTerms!({ id: data.partner!, termsId: row.termsId });
        if (result.termsId !== row.termsId || result.partnerId !== data.partner) throw new Error('UNVERIFIED');
        showTerms(result);
        return 'Sale terms verified.';
      })}>Inspect sale terms</Action>}
    {dispute && <p>{dispute.disputeId} · {label(dispute.status)} · {currency(dispute.contestedPaise)}</p>}
    {remaining > 0 && data.openPayoutDispute && dispute?.status !== 'HELD' && <form className="ops-stack" onSubmit={event => {
      const { value, reset } = formValues(event);
      submit(async () => {
        const result = await data.openPayoutDispute!({ id: row.payoutId, expectedVersion: row.version,
          contestedPaise: Number(value('amount')), evidenceId: value('disputeEvidence') });
        if (result.payoutId !== row.payoutId) throw new Error('UNVERIFIED');
        record(result);
        reset();
        return result.disputeId + ' · ' + label(result.status);
      });
    }}>
      <Field name="amount" label="Contested amount in paise" min={1} max={remaining} type="number" required />
      <Field name="disputeEvidence" label="Dispute evidence" required />
      <Action type="submit" tone="secondary">Open dispute</Action>
    </form>}
    {dispute?.status === 'HELD' && data.resolvePayoutDispute && <form className="ops-stack" onSubmit={event => {
      const { value } = formValues(event);
      submit(async () => {
        const result = await data.resolvePayoutDispute!({ id: dispute.disputeId, expectedVersion: dispute.version,
          resolution: value('resolution') === 'RELEASE' ? 'RELEASE' : 'ADJUST', evidenceId: value('decision') });
        if (result.payoutId !== row.payoutId || result.disputeId !== dispute.disputeId) throw new Error('UNVERIFIED');
        record(result);
        return result.disputeId + ' · ' + label(result.status);
      });
    }}>
      <Field name="decision" label="Resolution evidence" required />
      <label className="ops-line">Approved resolution<select className="rmz-input" name="resolution" required defaultValue="">
        <option value="" disabled>Select resolution</option><option value="RELEASE">Release held amount</option>
        <option value="ADJUST">Adjust payable amount</option></select></label>
      <Action type="submit">Confirm dispute resolution</Action>
    </form>}
  </div>;
}
