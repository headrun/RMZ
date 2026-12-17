'use client';

import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { ImportReviewQueue } from '@rmz/contracts/identity-and-tenancy';
import type { Binding } from '../../../../apps/web/rmz-portal/src/binding';
import { label, localTime } from '../../../../apps/web/rmz-portal/src/model';
import { ApiError } from '../../../../packages/api-clients/src';
import { Action, Card, Detail, ItemList, Status, type StatusState } from '../../../../packages/web-ui/src';
import type { PilotSession } from '../../client';

type Case = ImportReviewQueue['cases'][number];
type Notice = { state: StatusState; text: string; queue?: ImportReviewQueue; unconfirmed?: string };

function confirmed(caseId: string, queue?: ImportReviewQueue): Notice {
  return { state: 'success', queue, text: 'Handover accepted. You now own the review for case ' + caseId +
    '. Ask Tenant to choose Check original status. Keep the original import on hold until its outcome is verified.' };
}

function CaseDetails({ row, acceptedAt }: { row: Case; acceptedAt?: string }) {
  return <Detail items={[
    { label: 'Reference ending', value: row.suffix }, { label: 'Opened (IST)', value: localTime(row.openedAt) },
    { label: 'Import receipt', value: label(row.receipt) },
    ...(acceptedAt ? [{ label: 'Accepted (IST)', value: localTime(acceptedAt) }] : []),
  ]} />;
}

export function ImportReviews({ session, binding }: { session: PilotSession; binding: Binding }) {
  const [notice, report] = useState<Notice>();
  const request = useRef<AbortController | undefined>(undefined);
  const status = useRef<HTMLDivElement>(null);
  const hint = useId();
  const { authority } = binding;
  const current = binding.session.guard(() => !session.signal.aborted && !document.hidden && navigator.onLine);
  useLayoutEffect(() => {
    const cancel = () => request.current?.abort();
    session.signal.addEventListener('abort', cancel, { once: true });
    return () => {
      session.signal.removeEventListener('abort', cancel);
      cancel();
    };
  }, [session]);
  useLayoutEffect(() => {
    if (notice && notice.state !== 'loading') status.current?.focus();
  }, [notice]);

  async function review(selected?: Case) {
    if (request.current || !current() || !session.listImportReviews || !session.acceptImportReview) return;
    const controller = new AbortController();
    const { signal } = controller;
    const active = () => !signal.aborted && current();
    request.current = controller;
    const unconfirmed = selected?.caseId ?? notice?.unconfirmed;
    report({ state: 'loading', text: selected ? 'Checking handover…' : 'Checking import cases…' });
    try {
      if (selected) {
        const receipt = await session.acceptImportReview(authority, selected.caseId, signal);
        if (!active()) return;
        if (receipt.caseId !== selected.caseId) throw new ApiError('UNKNOWN_OUTCOME', 'pilot');
        report(confirmed(selected.caseId));
        return;
      }

      const queue = await session.listImportReviews(authority, signal);
      if (!active()) return;
      const { cases, accepted } = queue;
      // Only a matching case in this grant's history confirms a lost acknowledgement.
      if (unconfirmed && accepted?.some(row => row.caseId === unconfirmed)) {
        report(confirmed(unconfirmed, queue));
      } else if (unconfirmed && !cases.some(row => row.caseId === unconfirmed)) {
        report({ state: 'pending', queue, unconfirmed, text: 'Case ' + unconfirmed +
          ' is outside this list. Ask Tenant to choose Check original status and verify custody with site support.' });
      } else {
        report({ state: cases.length ? 'default' : 'empty', queue, text: cases.length
          ? 'Awaiting handover in this list · ' + cases.length + '.'
          : 'No import cases are awaiting handover.' });
      }
    } catch (error) {
      if (!active()) return;
      if (error instanceof ApiError && error.code === 'UNAUTHENTICATED') return session.close();
      if (unconfirmed) report({ state: 'pending', unconfirmed, text: 'Handover unconfirmed for case ' + unconfirmed +
        '. Check handover status before taking further action.' });
      else if (error instanceof ApiError && error.code === 'FORBIDDEN') {
        report({ state: 'denied', text: 'Access to import cases could not be verified. Check your assignment and sign in again.' });
      } else report({ state: 'error', text: 'Could not check import cases. Check your connection and try again.' });
    } finally {
      if (request.current === controller) request.current = undefined;
    }
  }

  const queue = notice?.queue;
  return <Card title="Employee import cases" description="Review handovers requested by Tenant.">
    {notice && <Status ref={status} tabIndex={-1} state={notice.state}>{notice.text}</Status>}
    <Action tone="secondary" disabled={notice?.state === 'loading'} onClick={() => void review()}>
      {notice?.unconfirmed ? 'Check handover status' : 'Review import cases'}
    </Action>
    {!!queue?.cases.length && <>
      <p className="rmz-hint" id={hint}>Match the full case ID with Tenant. The reference ending alone cannot identify a case.
        Accepting transfers responsibility for the review only. It does not approve, reject or repeat the import.</p>
      <ItemList>{queue.cases.map(row => <div className="ops-stack" key={row.caseId}
        role="group" aria-label={'Import case ' + row.caseId}>
        <strong id={hint + row.caseId}>Case {row.caseId}</strong>
        <CaseDetails row={row} />
        <Action aria-describedby={hint + row.caseId + ' ' + hint} onClick={() => void review(row)}>Accept handover</Action>
      </div>)}</ItemList>
    </>}
    {!!queue?.accepted?.length && <>
      <h3>Accepted handovers</h3>
      <p className="rmz-hint">Up to 100 recent cases accepted under this assignment. A handover records who owns
        the review. Check the import receipt separately.</p>
      <ItemList>{queue.accepted.map(row => <div className="ops-stack" key={row.caseId}
        role="group" aria-label={'Accepted import case ' + row.caseId}>
        <strong>Case {row.caseId}</strong>
        <CaseDetails row={row} acceptedAt={row.acceptedAt} />
      </div>)}</ItemList>
    </>}
  </Card>;
}
