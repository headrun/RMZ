import { useEffect, useRef, useState } from 'react';
import { ApiError } from '@rmz/api-clients';
import type { Output } from '@rmz/contracts';
import { Action, Card, Field, Status } from '@rmz/web-ui';
import { command, localTime, RefreshRequired, reportDays, type Additional, type Portal, type Report } from './model';
import { useFeedback } from './feedback';

export function Usage({ assignment, actions, additional, can }: Portal) {
  const [reports, setReports] = useState<(Report | undefined)[]>();
  const { run, busy, message } = useFeedback();
  const dates = reportDays(assignment.asOfDay);
  if (!can('getScopedReport')) return <Status state="denied">Team usage is outside your assignment.</Status>;
  return <Card title="Seven days of team usage" description={assignment.team + ' · Daily counts, shown separately for each day.'}
    actions={<Action tone="secondary" busy={busy} onClick={() => void run(async () => {
      setReports(undefined);
      const snapshots = await Promise.all(dates.map(async day => {
        try {
          const result = await actions.getScopedReport({ type: 'TENANT_USAGE', day });
          return result.result.type === 'TENANT_USAGE' && result.day === day ? result : undefined;
        } catch (error) {
          if (error instanceof ApiError && (error.code === 'FORBIDDEN' || error.code === 'UNAUTHENTICATED')) throw error;
          return undefined;
        }
      }));
      setReports(snapshots);
    })}>{reports ? 'Refresh usage' : 'View usage'}</Action>}>
    {assignment.pilot && <p className="rmz-hint">Each IST day counts distinct bays used, confirmed arrivals and redeemed vouchers.
      Confirmed bookings appear on the day they were made.</p>}
    {message}
    {reports && <>
      {reports.some(row => row?.freshness !== 'CURRENT') &&
        <Status state="pending">Some snapshots are delayed or missing. A gap does not mean zero usage.</Status>}
      <div className="tenant-table" tabIndex={0} role="region" aria-label="Daily usage by date">
        <table><caption>Daily snapshots · IST</caption>
          <thead><tr>{['Day', 'Fixed bays', 'Flexible bays', 'Arrivals', 'Redemptions', 'Bookings', 'Freshness'].map(h => <th key={h} scope="col">{h}</th>)}</tr></thead>
          <tbody>{dates.map((date, i) => {
            const row = reports[i];
            const data = row?.result;
            return <tr key={date}><th scope="row">{date}</th>
              {data?.type === 'TENANT_USAGE' && row?.freshness !== 'GAP'
                ? <><td>{data.fixedBaysUsed}</td><td>{data.flexibleBaysUsed}</td><td>{data.visitorArrivals}</td>
                  <td>{data.voucherRedemptions}</td><td>{data.confirmedBookings}</td>
                  <td>{row?.freshness === 'DELAYED' ? 'Delayed' : 'Current'} · {new Date(row!.asOf).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' })}</td></>
                : <td colSpan={6}>Missing snapshot</td>}</tr>;
          })}</tbody>
        </table>
      </div>
      {additional && can('requestReportExport') && can('getReportExport') && can('claimReportDownload')
        && can('downloadReportExport') && <Export api={additional} reports={reports} />}
    </>}
  </Card>;
}

type Job = Output<'getReportExport'>;
type Reference = { exportId: string; day: string; snapshotVersion: number };
const current = (report: Report | undefined): report is Report =>
  report?.freshness === 'CURRENT' && report.result.type === 'TENANT_USAGE';

function Export({ api, reports }: { api: Additional; reports: (Report | undefined)[] }) {
  const days = reports.filter(current);
  const [selected, setSelected] = useState(days[0]?.day);
  const [ref, setRef] = useState<Reference>();
  const [status, setStatus] = useState<Job>();
  const { run, busy, message, show } = useFeedback();
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const snapshot = days.find(row => row.day === selected);
  if (!snapshot) return null;
  const done = status && ['EXPIRED', 'ACCESSED', 'FAILED'].includes(status.state.status);

  async function refresh(target: Reference) {
    setStatus(undefined);
    const job = await api.getReportExport({ exportId: target.exportId });
    if (job.exportId !== target.exportId || job.snapshotVersion !== target.snapshotVersion
        || (status?.exportId === job.exportId && job.version < status.version)) throw new RefreshRequired();
    setStatus(job);
  }
  function begin(report: Report) {
    const next = { exportId: crypto.randomUUID(), day: report.day, snapshotVersion: report.version };
    void run(async () => {
      setStatus(undefined);
      setRef(next);
      const receipt = await api.requestReportExport(command<'requestReportExport'>({ type: 'TENANT_USAGE', ...next }));
      if (receipt.exportId !== next.exportId || receipt.snapshotVersion !== next.snapshotVersion) throw new RefreshRequired();
      await refresh(next);
    });
  }
  function download(job: Job, report: Report) {
    void run(async () => {
      const { exportId, version, state } = job;
      if (state.status !== 'CLAIMED' || report.version !== job.snapshotVersion || report.result.type !== 'TENANT_USAGE') return;
      // This read consumes the claim. Until status is checked again, never
      // redisplay the download action, even on a lost response.
      setStatus(undefined);
      const file = await api.downloadReportExport({ exportId, downloadId: state.downloadId });
      const columns = Object.entries(report.result).filter(([key]) => key !== 'type');
      const header = ['day', ...columns.map(([key]) => key)].join(',');
      const row = [report.day, ...columns.map(([, value]) => value)].join(',');
      if (file.exportId !== exportId || file.version <= version || file.csv !== header + '\r\n' + row + '\r\n') {
        throw new RefreshRequired();
      }
      if (!active.current) return;
      const link = document.createElement('a');
      const url = URL.createObjectURL(new Blob([file.csv], { type: file.contentType }));
      link.href = url;
      link.download = 'team-usage-' + report.day + '.csv';
      try { link.click(); }
      finally { window.setTimeout(() => URL.revokeObjectURL(url), 1000); }
      await refresh({ exportId, day: report.day, snapshotVersion: report.version });
      show({ state: 'success', text: 'CSV sent to the browser. Check your downloads.' });
    });
  }

  return <div className="tenant-stack">
    <h3>Export one day</h3>
    <label>Current snapshot
      <select className="rmz-input" value={selected} disabled={busy || (!!ref && !done)}
        onChange={event => { setSelected(event.target.value); setRef(undefined); setStatus(undefined); show(undefined); }}>
        {days.map(day => <option key={day.day}>{day.day}</option>)}
      </select>
    </label>
    {message}
    {ref && <>
      <p>Export reference · {ref.exportId}</p>
      {status && <Status state={status.state.status === 'FAILED' ? 'error' : 'default'}>
        {status.state.status.toLowerCase()}
        {'expiresAt' in status.state && ' · Expires ' + localTime(status.state.expiresAt)}
        {status.state.status === 'ACCESSED' && ' · Already accessed. This download cannot be used again.'}
        {status.state.status === 'FAILED' && ' · ' + status.state.reason.toLowerCase().replaceAll('_', ' ')}
      </Status>}
      <div className="rmz-actions">
        {!done && <Action tone="secondary" busy={busy} onClick={() => void run(() => refresh(ref))}>Check export status</Action>}
        {status?.state.status === 'READY' && <Action busy={busy} onClick={() => void run(async () => {
          setStatus(undefined);
          const claim = await api.claimReportDownload(command<'claimReportDownload'>({
            exportId: ref.exportId, expectedVersion: status.version,
          }));
          if (claim.exportId !== ref.exportId || claim.version <= status.version) throw new RefreshRequired();
          const verified = await api.getReportExport({ exportId: ref.exportId });
          if (verified.exportId !== ref.exportId || verified.snapshotVersion !== ref.snapshotVersion ||
              verified.version !== claim.version || verified.state.status !== 'CLAIMED' ||
              verified.state.downloadId !== claim.downloadId) throw new RefreshRequired();
          setStatus(verified);
        })}>Claim download</Action>}
        {status?.state.status === 'CLAIMED' &&
          <Action busy={busy} onClick={() => download(status, snapshot)}>Download CSV once</Action>}
      </div>
    </>}
    {(!ref || done) && <>
      <div><Action busy={busy} onClick={() => begin(snapshot)}>Request usage CSV</Action></div>
      <form className="tenant-row" autoComplete="off" onSubmit={event => {
        event.preventDefault();
        const exportId = String(new FormData(event.currentTarget).get('export')).trim();
        void run(async () => {
          const next = { exportId, day: snapshot.day, snapshotVersion: snapshot.version };
          await refresh(next);
          setRef(next);
        });
      }}>
        <Field label="Existing export reference" hint="Select the original day above." name="export" maxLength={128} required />
        <Action tone="secondary" busy={busy} type="submit">Resume export</Action>
      </form>
    </>}
  </div>;
}
