'use client';

import { ApiError } from '@rmz/api-clients';
import type { Input, Output } from '@rmz/contracts';
import {
  useClaimReportDownload, useGetOutletBenefits, useGetRatingSummary, useGetScopedReport, useQuerySession,
} from '@rmz/query-hooks';
import { Card, Detail, Field, Status } from '@rmz/web-ui';
import { useEffect, useRef, useState } from 'react';
import type { Binding } from './connected';
import { Submit, type Listing } from './forms';
import { PartnerRating, Sales } from './orders';
import { ReadState } from './pagination';
import { human, money, when } from './portal';

type Report = Output<'getScopedReport'>;
export type RequestExport = (selection: Input<'getScopedReport'>, version: number, label: string) => Promise<void>;

function Benefits({ id, report }: { id: string; report: Report }) {
  const benefits = useGetOutletBenefits({ id, day: report.day, snapshotVersion: report.version });
  const data = benefits.data;
  if (!data || benefits.error) return <ReadState query={benefits} />;
  if (data.outletId !== id || data.day !== report.day || data.version !== report.version ||
      Date.parse(data.asOf) !== Date.parse(report.asOf)) {
    return <Status state="denied">The benefit totals do not match this outlet and daily report. Refresh the report.</Status>;
  }
  return <Card title="Discounts and rewards" description="Confirmed amounts after reversals. Pending and disputed amounts are excluded.">
    <Detail items={[
      { label: 'Discounts', value: money(data.discountPaise) },
      { label: 'Voucher redemptions', value: data.voucherRedemptions },
      { label: 'Voucher value', value: money(data.voucherPaise) },
      { label: 'Points redeemed', value: data.pointsRedeemed },
      { label: 'Points value', value: money(data.pointsValuePaise) },
    ]} />
  </Card>;
}

export function DailyReport({ partner, event, request }: { partner: Binding; event?: Listing; request?: RequestExport }) {
  const [day, select] = useState(() => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10));
  const selection: Input<'getScopedReport'> = event ? { type: 'ORGANISER_SALES', day, itemId: event.id } : { type: 'OUTLET_DAILY', day };
  const report = useGetScopedReport(selection);
  const subject = event ? { kind: 'EVENT', id: event.id } as const : { kind: 'OUTLET', id: partner.id } as const;
  const mayReadRating = partner.can('getRatingSummary') && (event ? partner.role === 'organiser' : partner.role === 'outlet');
  const rating = useGetRatingSummary(subject, { enabled: mayReadRating });
  const data = report.data;
  const matches = data && data.day === day && (event ?
    data.result.type === 'ORGANISER_SALES' && data.result.eventId === event.id : data.result.type === 'OUTLET_DAILY');
  const [busy, setBusy] = useState(false);
  const unavailable = partner.pilot && report.error instanceof ApiError && report.error.code === 'NOT_FOUND';
  return <>
    {partner.pilot && <p className="partner-caption">{event ?
      'Bookings made on the selected date in IST, including subsequent admissions and refunds.' :
      'Accepted orders placed on the selected date in IST, including subsequent refunds and payouts.'}</p>}
    <div className="partner-line">
      <Field label="Report date (IST)" type="date" required max="9999-12-31" value={day} disabled={busy}
        onChange={input => { if (input.target.validity.valid) select(input.target.value); }} />
      <Submit label="Refresh report" run={async () => {
        await Promise.all([report.refetch(), mayReadRating && rating.refetch()]);
      }} />
    </div>
    {unavailable ? <Status state="empty">No daily report is available for this selection.</Status> :
      !data || report.error ? <ReadState query={report} /> : !matches ?
      <Status state="denied">The report does not match the selected day or assignment.</Status> : <>
        <Sales eventId={event?.id} report={data} />
        {data.freshness === 'CURRENT' && <>
          {/* A cached report can be superseded while returning to Sales. Its benefit pin is no longer valid. */}
          {!event && !report.isFetching && partner.can('getOutletBenefits') && <Benefits id={partner.id} report={data} />}
          {request && !report.isFetching && <div className="rmz-actions">
            <Submit label="Export daily report" onPending={setBusy}
              run={() => request(selection, data.version, (event?.title ?? partner.name) + ' · ' + day)} />
          </div>}
        </>}
      </>}
    {mayReadRating && (partner.pilot && rating.error instanceof ApiError && rating.error.code === 'NOT_FOUND' ?
      <Status state="empty">Ratings are unavailable for this selection.</Status> :
      !rating.data || rating.error ? <ReadState query={rating} /> :
      rating.data.id !== subject.id || rating.data.kind !== subject.kind ?
        <Status state="denied">The ratings do not match the selected assignment.</Status> :
        <PartnerRating rating={rating.data} />)}
  </>;
}

type Receipt = Output<'getReportExport'>;
export type ExportJob = { operation: 'requestReportExport'; id: string };
export type ExportView = { label: string; snapshotVersion: number; queued?: Output<'requestReportExport'> };

function saveCsv(file: Output<'downloadReportExport'>) {
  const url = URL.createObjectURL(new Blob([file.csv], { type: file.contentType }));
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = 'partner-report.csv';
    link.click();
  } finally {
    URL.revokeObjectURL(url);
  }
}

// One protected export reference covers request, claim and one-time access.
// A missing reply always leads back to the status read, never an automatic replay.
export function ReportExport({ job, view, finish }: {
  job: ExportJob; view?: ExportView; finish: () => Promise<void>;
}) {
  const session = useQuerySession();
  const claim = useClaimReportDownload();
  const [receipt, update] = useState<Receipt | undefined>(view?.queued);
  const [busy, setBusy] = useState(false);
  const [sent, markSent] = useState(false);
  const snapshot = useRef(view?.snapshotVersion);
  const latest = useRef(view?.queued?.version ?? 0);
  const current = session.guard(() => navigator.onLine && !document.hidden);
  function verify(exportId: string, version: number) {
    if (!current() || exportId !== job.id || version < latest.current) throw new ApiError('VERSION_CONFLICT', 'export');
    latest.current = version;
  }
  const state = receipt?.state;
  const terminal = state?.status === 'EXPIRED' || state?.status === 'ACCESSED' || state?.status === 'FAILED';
  const deadline = state && 'expiresAt' in state ? Date.parse(state.expiresAt) : undefined;
  const [now, tick] = useState(() => Date.now());
  const expired = deadline !== undefined && deadline <= now;
  useEffect(() => {
    if (!deadline || expired) return;
    const timer = window.setTimeout(() => tick(Date.now()), Math.min(60_000, Math.max(0, deadline - Date.now())));
    return () => window.clearTimeout(timer);
  }, [deadline, expired, now]);
  return <Card title="Daily report export" description={view?.label ?? 'Earlier export on this assignment'}>
    {sent ? <Status state="success">CSV sent to your browser.</Status> : !state ? <Status state="pending">Check the original export before continuing.</Status> :
      state.status === 'ACCESSED' ? <Status state="success">The file was already accessed. Check your downloads before requesting another export.</Status> :
      state.status === 'FAILED' ? <Status state="error">Export failed. {human(state.reason)}.</Status> :
      state.status === 'EXPIRED' ? <Status state="denied">Export expired. Return to reports to start again.</Status> :
      expired ? <Status state="denied">Export expired. Check its status before starting again.</Status> :
      <Status state="default">{human(state.status)} · Snapshot v{receipt.snapshotVersion}
        {'expiresAt' in state && ' · Expires ' + when(state.expiresAt)}</Status>}
    <fieldset className="rmz-actions" disabled={busy}>
      {!sent && !terminal && <Submit label="Check export status" onPending={setBusy} run={async () => {
        update(undefined);
        const result = await session.read('getReportExport', { exportId: job.id });
        verify(result.exportId, result.version);
        if (snapshot.current !== undefined && result.snapshotVersion !== snapshot.current) throw new ApiError('VERSION_CONFLICT', 'snapshot');
        snapshot.current = result.snapshotVersion;
        update(result);
      }} />}
      {receipt && !expired && state?.status === 'READY' && <Submit label="Claim CSV" onPending={setBusy} run={async () => {
        update(undefined);
        if (!current() || Date.parse(state.expiresAt) <= Date.now()) throw new ApiError('EXPIRED', 'export');
        const result = await claim.mutateAsync({
          input: { exportId: job.id, expectedVersion: receipt.version }, idempotencyKey: crypto.randomUUID(),
        });
        verify(result.exportId, result.version);
        if (result.version <= receipt.version) throw new ApiError('VERSION_CONFLICT', 'claim');
        update({ ...receipt, version: result.version,
          state: { status: 'CLAIMED', downloadId: result.downloadId, expiresAt: result.expiresAt } });
      }} />}
      {receipt && !expired && state?.status === 'CLAIMED' && <Submit label="Download CSV" onPending={setBusy} run={async () => {
        update(undefined);
        if (!current() || Date.parse(state.expiresAt) <= Date.now()) throw new ApiError('EXPIRED', 'export');
        const file = await session.read('downloadReportExport', { exportId: job.id, downloadId: state.downloadId });
        verify(file.exportId, file.version);
        if (file.version <= receipt.version) throw new ApiError('VERSION_CONFLICT', 'download');
        saveCsv(file);
        markSent(true);
      }} />}
      {(state || sent) && <Submit label={terminal || sent ? 'Return to reports' : 'Leave without downloading'}
        onPending={setBusy} run={finish} />}
    </fieldset>
  </Card>;
}
