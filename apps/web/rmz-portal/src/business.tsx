import { useState } from 'react';
import { operations } from '@rmz/contracts';
import { Action, Card, CardGrid, Detail, Field, ItemList, Status } from '@rmz/web-ui';
import { currency, instant, label, localTime, type Finance, type Publishing, type Submit } from './model';
import { Creative, DraftEditor } from './campaigns';
import { PartnerFinance, PaymentTrail } from './partners';
import { LedgerComparison } from './reports';
import { Summary } from './operations';
import { formValues } from './forms';

export function Publications({ data, submit }: { data: Publishing; submit: Submit }) {
  const { publication, report } = data;
  const engagement = report?.result.type === 'CONTENT_ENGAGEMENT' && report.result.publicationId === publication?.id
    ? report.result : undefined;
  const [title, setTitle] = useState('');
  const [invalid, warn] = useState(false);
  const [copy, setCopy] = useState('');
  const editing = !publication || publication.state === 'WITHDRAWN';
  const format = label(publication?.draft.content.kind ?? 'ANNOUNCEMENT');
  return <>
    {data.withdrawn && <Status state="success">Withdrawn · {data.withdrawn}</Status>}
    {data.selectPublication && <details>
      <summary>Open another publication</summary>
      <form className="ops-stack" onSubmit={event => {
        const { value } = formValues(event);
        const result = operations.previewPublication.input.safeParse({ id: value('publicationId') });
        warn(!result.success);
        if (result.success) data.selectPublication?.(result.data.id);
      }}>
        <Field name="publicationId" label="Publication reference" required error={invalid ? 'Enter a valid publication reference.' : undefined} />
        <div className="rmz-actions">
          <Action type="submit" tone="secondary">Open preview</Action>
          {publication && data.createPublication && <Action tone="secondary" onClick={() => data.selectPublication?.()}>Start another draft</Action>}
        </div>
      </form>
    </details>}
    <CardGrid>
      {editing && data.createPublication && <DraftEditor data={data} submit={submit}
        changed={(headline, text) => { setTitle(headline); setCopy(text); }} />}
      <Card title="Audience preview" description={data.audience}>
        {editing && title.trim() ? <>
          <strong>{title}</strong><p className="ops-copy">{copy}</p><span className="ops-muted">Unsaved preview</span>
        </> : publication ? <>
          <h3>{publication.draft.title}</h3>
          <Creative data={data} submit={submit} />
          <Status state={publication.state === 'LIVE' ? 'success' : 'default'}>{label(publication.state)}</Status>
          {publication.schedule && <Detail items={[
            { label: 'Starts', value: localTime(publication.schedule.startsAt) },
            { label: 'Ends', value: localTime(publication.schedule.endsAt) },
          ]} />}
        </> : <Status state="empty">Enter a headline to preview the notice here.</Status>}
      </Card>
      {publication && !editing && <Card title="Publication window" description="All times are Indian Standard Time.">
        {publication.state === 'DRAFT' && data.schedulePublication && <form className="ops-stack" onSubmit={event => {
          const { value } = formValues(event);
          submit(async () => {
            if (value('end') <= value('start')) throw new Error('BAD_WINDOW');
            const result = await data.schedulePublication!({ id: publication.id, expectedVersion: publication.version,
              startsAt: instant(value('start')), endsAt: instant(value('end')) });
            return format + ' · ' + label(result.state);
          });
        }}>
          <Field name="start" label="Publish at" type="datetime-local" required />
          <Field name="end" label="Remove at" type="datetime-local" required />
          <Action type="submit">Schedule {format.toLowerCase()}</Action>
        </form>}
        {data.withdrawPublication && <Action tone="danger" onClick={() => submit(async () => {
          await data.withdrawPublication!({ id: publication.id, expectedVersion: publication.version });
          return format + ' withdrawn.';
        })}>Withdraw {format.toLowerCase()}</Action>}
      </Card>}
    </CardGrid>
    {report && engagement && <Card title="Engagement" description={label(report.freshness) + ' · ' + localTime(report.asOf)}>
      <Summary items={[['Views', engagement.views], ['Taps', engagement.taps], ['Redemptions', engagement.redemptions]]} />
    </Card>}
  </>;
}

export function Reconciliation({ data, submit }: { data: Finance; submit: Submit }) {
  const { ledger, exceptions, dayPicker } = data;
  const [confirm, setConfirm] = useState<number>();
  const [invalidDay, warnDay] = useState(false);
  const closed = ledger.status === 'CLOSED';
  const ended = !dayPicker || ledger.businessDay < dayPicker.today;
  const needsReview = ledger.status === 'BLOCKED' || ledger.unexplainedCount > 0 ||
    exceptions.items.some(item => item.status === 'OPEN') || !!exceptions.nextCursor;
  const blocked = !ended || needsReview;
  return <>
    {dayPicker && <form className="rmz-actions" onSubmit={event => {
      const { value } = formValues(event);
      const day = operations.getDailyReconciliation.input.safeParse({ businessDay: value('businessDay') });
      if (!day.success || day.data.businessDay > dayPicker.today) {
        warnDay(true);
        return;
      }
      warnDay(false);
      dayPicker.select(day.data.businessDay);
    }}>
      <Field type="date" name="businessDay" label="Business day (IST)" required max={dayPicker.today}
        defaultValue={ledger.businessDay} error={invalidDay ? 'Choose today or a previous business day.' : undefined} />
      <Action type="submit" tone="secondary">View day</Action>
    </form>}
    <Summary items={[['Collections', currency(ledger.collectedPaise)], ['Payouts', currency(ledger.payoutPaise)],
      ['RMZ share', currency(ledger.retainedPaise)]]} />
    <CardGrid>
      <Card title="Settlement" description={ledger.businessDay + ' · IST'}>
        {data.refreshFinance && <div className="rmz-actions">
          <Action tone="secondary" onClick={() => submit(async () => {
            await data.refreshFinance!();
            return 'Finance records refreshed for ' + ledger.businessDay + '.';
          })}>Refresh finance records</Action>
          <span>{label(ledger.status)} · Ledger version {ledger.version}</span>
        </div>}
        <Detail items={[
          { label: 'Benefits', value: currency(ledger.benefitPaise) },
          { label: 'Refunds', value: currency(ledger.refundedPaise) },
          { label: 'Fees', value: currency(ledger.feesPaise) },
          { label: 'Taxes', value: currency(ledger.taxesPaise) },
          { label: 'Held', value: currency(ledger.heldPaise) },
          { label: 'Carried forward', value: currency(ledger.carriedPaise) },
          { label: 'Unexplained items', value: ledger.unexplainedCount },
        ]} />
        {closed ? <Status state="success">Day closed</Status> : <>
          {!ended && <Status state="pending">Closure is available after midnight IST.</Status>}
          {needsReview && <Status state="pending">{ledger.unexplainedCount
            ? 'Unexplained amounts block closure. Ask Finance to reconcile the ledger.'
            : 'Review all exceptions before closing the day.'}</Status>}
          {data.closeReconciliationDay && (confirm === ledger.version && !blocked
            ? <div className="ops-stack">
              <p>Confirm closure for {ledger.businessDay}. Only documented balances can carry forward.</p>
              <div className="rmz-actions">
                <Action onClick={() => submit(async () => {
                  const result = await data.closeReconciliationDay!({ businessDay: ledger.businessDay, expectedVersion: ledger.version });
                  setConfirm(undefined);
                  return result.businessDay + ' · ' + label(result.status);
                })}>Confirm closure</Action>
                <Action tone="secondary" onClick={() => setConfirm(undefined)}>Cancel</Action>
              </div>
            </div> : <Action disabled={blocked} onClick={() => setConfirm(ledger.version)}>Close day</Action>)}
        </>}
      </Card>
      <Card title="Exceptions" description="Keep the disputed amount separate from verified funds.">
        {!exceptions.items.length && <Status state="empty">No exceptions returned for this day.</Status>}
        <ItemList>{exceptions.items.map(item => <div className="ops-stack" key={item.caseId}>
          <div className="ops-row"><strong>{item.caseId} · {label(item.category)}</strong><span>{currency(item.amountPaise)}</span></div>
          <p>{item.obligationId} · Opened {localTime(item.openedAt)}</p>
          <Status state={item.status === 'OPEN' ? 'pending' : 'success'}>{label(item.status)}</Status>
          {item.settlementDate && <p>Settlement date · {item.settlementDate}</p>}
          <PaymentTrail data={data} obligationId={item.obligationId} />
          {item.followUp && <Detail items={[
            { label: 'Evidence', value: item.followUp.evidenceId }, { label: 'Owner', value: item.followUp.ownerId },
            { label: label(item.followUp.nextAction), value: localTime(item.followUp.nextActionAt) },
          ]} />}
          {item.status === 'OPEN' && item.category !== 'UNEXPLAINED' && data.documentFinanceException && !closed &&
            <form className="ops-stack" onSubmit={event => {
              const { value } = formValues(event);
              submit(async () => {
                await data.documentFinanceException!({
                  id: item.caseId, expectedVersion: item.version, evidenceId: value('evidence'), ownerId: value('owner'),
                  nextAction: 'FINANCE_REVIEW', nextActionAt: instant(value('review')),
                });
                return 'Follow-up recorded for ' + item.caseId + '.';
              });
            }}>
              <Field label="Evidence reference" name="evidence" required />
              <Field label="Review owner" name="owner" required />
              <Field type="datetime-local" name="review" label="Finance review at (IST)" required />
              <Action type="submit">Document exception</Action>
            </form>}
        </div>)}</ItemList>
        {data.exceptionPages}
        {exceptions.nextCursor && <Status state="pending">Additional exceptions need review. Closure unavailable on this page.</Status>}
      </Card>
    </CardGrid>
    <PartnerFinance data={data} submit={submit} />
    {data.report && <LedgerComparison ledger={ledger} report={data.report} />}
  </>;
}
