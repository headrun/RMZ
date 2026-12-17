import { useState } from 'react';
import type { Input, Output } from '@rmz/contracts';
import { useClaimReportDownload, useRequestReportExport } from '@rmz/query-hooks';
import { Action, Card, Detail, Status } from '@rmz/web-ui';
import { command, permitted, type Binding } from './binding';
import { currency, label, localTime, type Finance, type Submit } from './model';

type Snapshot = Output<'getScopedReport'>;
type Job = Output<'getReportExport'>;

export function LedgerComparison({ report, ledger }: { report: Snapshot; ledger: Finance['ledger'] }) {
  const row = report.result;
  if (row.type !== 'FINANCE_DAILY' || report.day !== ledger.businessDay) return null;
  const values: [string, number, number][] = [
    ['Collections', row.collectionsPaise, ledger.collectedPaise], ['Refunds', row.refundsPaise, ledger.refundedPaise],
    ['Payouts', row.payoutsPaise, ledger.payoutPaise], ['RMZ share', row.retainedPaise, ledger.retainedPaise],
    ['Disputed', row.disputedPaise, ledger.heldPaise], ['Carry forward', row.carryForwardPaise, ledger.carriedPaise],
  ];
  const differs = values.some(([, value, actual]) => value !== actual) || row.unexplainedItems !== ledger.unexplainedCount;
  return <Card title="Finance report" description={row.reconciliationId + ' · ' + report.day + ' · ' + localTime(report.asOf)}>
    <Status state={differs || report.freshness !== 'CURRENT' ? 'pending' : 'success'}>
      {label(report.freshness)} · {differs ? 'Figures differ. Review the ledger and statement.' :
        'Report and ledger figures agree. Bank settlement still requires verification.'}
    </Status>
    <Detail items={[...values.map(([name, value, actual]) => ({
      label: name, value: currency(value) + (value === actual ? '' : ' · Ledger ' + currency(actual)),
    })), { label: 'Unexplained items', value: row.unexplainedItems }]} />
  </Card>;
}

// Download is an explicit action. Never prefetch, display the claim token, or
// automatically restart a download after an interrupted response.
export function ExportReport({ binding, report, submit }: { binding: Binding; report: Snapshot; submit: Submit }) {
  const [job, update] = useState<Job>();
  const [consumed, consume] = useState(false);
  const request = command(binding, 'requestReportExport', useRequestReportExport());
  const claim = command(binding, 'claimReportDownload', useClaimReportDownload());
  if (!request || !claim || !permitted(binding, 'getReportExport') || !permitted(binding, 'downloadReportExport')) return null;
  const { result } = report;
  const selection: Input<'getScopedReport'> = { type: result.type, day: report.day,
    ...(result.type === 'CONTENT_ENGAGEMENT' ? { itemId: result.publicationId } : {}) };
  const status = job?.state.status;
  const terminal = status === 'ACCESSED' || status === 'EXPIRED' || status === 'FAILED';
  return <Card title="Report export" description={label(result.type) + ' · ' + report.day + ' · Version ' + report.version}>
    {job && <Status state={status === 'FAILED' ? 'error' : 'default'}>
      {label(job.state.status)}{'reason' in job.state && ' · ' + label(job.state.reason)}
      {'expiresAt' in job.state && ' · Expires ' + localTime(job.state.expiresAt)}
      {'accessedAt' in job.state && ' · ' + localTime(job.state.accessedAt)}
    </Status>}
    {(!job || terminal) && (report.freshness === 'CURRENT'
      ? <Action tone="secondary" onClick={() => submit(async () => {
        const exportId = crypto.randomUUID();
        const receipt = await request({ ...selection, exportId, snapshotVersion: report.version });
        if (receipt.exportId !== exportId || receipt.snapshotVersion !== report.version) throw new Error('UNVERIFIED');
        consume(false);
        update(receipt);
        return 'Export requested. Check progress here.';
      })}>Request CSV</Action>
      : <Status state="pending">Wait for current figures before requesting a file.</Status>)}
    {job && !terminal && <div className="rmz-actions">
      <Action tone="secondary" onClick={() => submit(async () => {
        const result = await binding.session.read('getReportExport', { exportId: job.exportId });
        if (result.exportId !== job.exportId || result.snapshotVersion !== report.version) throw new Error('UNVERIFIED');
        update(result);
        return 'Export status checked.';
      })}>Check export</Action>
      {status === 'READY' && <Action onClick={() => submit(async () => {
        const result = await claim({ exportId: job.exportId, expectedVersion: job.version });
        if (result.exportId !== job.exportId) throw new Error('UNVERIFIED');
        update({ ...job, version: result.version, state: {
          status: 'CLAIMED', downloadId: result.downloadId, expiresAt: result.expiresAt,
        } });
        return 'One download is ready. Save only to an approved device.';
      })}>Claim download</Action>}
      {status === 'CLAIMED' && !consumed && <Action onClick={() => submit(async () => {
        if (job.state.status !== 'CLAIMED') throw new Error('UNVERIFIED');
        consume(true);
        const file = await binding.session.read('downloadReportExport', { exportId: job.exportId, downloadId: job.state.downloadId });
        if (file.exportId !== job.exportId) throw new Error('UNVERIFIED');
        const link = document.createElement('a');
        link.download = result.type + '-' + report.day + '.csv';
        link.href = URL.createObjectURL(new Blob([file.csv], { type: file.contentType }));
        try { link.click(); } finally { URL.revokeObjectURL(link.href); }
        return 'Download sent to this browser. Check export for the access record.';
      })}>Download CSV once</Action>}
    </div>}
  </Card>;
}
