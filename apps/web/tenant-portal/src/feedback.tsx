import { useRef, useState } from 'react';
import { ApiError } from '@rmz/api-clients';
import { Status, type StatusState } from '@rmz/web-ui';
import { RefreshRequired } from './model';

export type Notice = { state: StatusState; text: string };
export function feedback(error: unknown): Notice {
  if (error instanceof RefreshRequired || (error instanceof ApiError && error.code === 'VERSION_CONFLICT')) {
    return { state: 'conflict', text: 'This record changed. Reload it and check the latest details before continuing.' };
  }
  if (error instanceof ApiError) {
    const state = error.code === 'FORBIDDEN' || error.code === 'UNAUTHENTICATED' ? 'denied'
      : error.retry === 'LOOKUP' ? 'pending' : error.retry === 'BACKOFF' ? 'offline' : 'error';
    return { state, text: error.message + ' Reference ' + error.correlationId + '.' };
  }
  return { state: 'error', text: 'Unable to verify this request. Check the original record or contact campus support.' };
}

// This guard controls form feedback and rapid clicks only. The gateway owns every decision.
export function useFeedback() {
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [notice, show] = useState<Notice>();
  async function run(work: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    show(undefined);
    try { await work(); }
    catch (error) { show(feedback(error)); }
    finally { lock.current = false; setBusy(false); }
  }
  return { busy, run, show, notice, message: notice && <Status state={notice.state}>{notice.text}</Status> };
}

export function Metrics({ rows }: { rows: [string, string | number][] }) {
  return <dl className="rmz-metrics tenant-metrics">
    {rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
  </dl>;
}
