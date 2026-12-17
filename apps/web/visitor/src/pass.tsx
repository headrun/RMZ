import { useEffect, useEffectEvent, useState, type ReactNode } from 'react';
import { ApiError } from '@rmz/api-clients';
import type { Output } from '@rmz/contracts';
import { useIssueCampusCredential, useQuerySession } from '@rmz/query-hooks';
import { Status } from '@rmz/web-ui';
import { time } from './visit';

type Credential = Output<'issueCampusCredential'>;
export type Presenter = (credential: Credential) => ReactNode;

export function RotatingPass({ present, itinerary, stop, confirmIssue }: {
  present: Presenter; itinerary: Output<'getVisitorItinerary'>; stop: () => void;
  confirmIssue?: { alerts: boolean };
}) {
  const session = useQuerySession();
  const issue = useIssueCampusCredential();
  const [valid, display] = useState<Credential>();
  const [problem, fail] = useState<'expired' | 'unconfirmed'>();
  const { id, memberId, entitlementId, endsAt } = itinerary;
  const request = useEffectEvent(async (signal: AbortSignal) => {
    const credential = await issue.mutateAsync({ signal,
      input: { issuanceId: crypto.randomUUID(), medium: 'ROTATING_QR' }, idempotencyKey: crypto.randomUUID(),
    });
    if (confirmIssue && !signal.aborted) {
      // Issuance invalidates both member reads. Join those in-flight queries
      // before the QR can be scanned and reception rotates the member grant.
      const [current] = await Promise.all([
        session.read('getVisitorItinerary', { id, memberId }),
        confirmIssue.alerts && session.read('listCampusAlerts', {}),
      ]);
      if (current.id !== id || current.memberId !== memberId || current.entitlementId !== entitlementId ||
          current.endsAt !== endsAt || current.version !== itinerary.version) {
        if (!signal.aborted) stop();
        return;
      }
    }
    return credential;
  });

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    let previous: { passId: string; credentialId: string } | undefined;
    const end = Date.parse(endsAt);
    const active = () => !signal.aborted && session.guard(() => true)();
    async function rotate() {
      if (!active()) return;
      display(undefined);
      if (document.hidden || !navigator.onLine || Date.now() >= end) return stop();
      if (previous) {
        // Checkout can complete while the old material is visible. Verify again
        // before requesting any new representation of the same entitlement.
        try {
          const fresh = await session.read('getVisitorItinerary', { id, memberId });
          if (!active()) return;
          if (fresh.id !== id || fresh.memberId !== memberId || fresh.entitlementId !== entitlementId ||
              fresh.endsAt !== endsAt || Date.now() >= end) return stop();
        } catch { if (active()) stop(); return; }
      }
      try {
        const record = await request(signal);
        if (!record || !active()) return;
        if (record.medium !== 'ROTATING_QR' || (previous &&
          (record.passId !== previous.passId || record.credentialId === previous.credentialId))) return fail('unconfirmed');
        const until = Math.min(end, Date.parse(record.expiresAt));
        if (until <= Date.now()) return fail('expired');
        previous = { passId: record.passId, credentialId: record.credentialId };
        display(record);
        const schedule = () => {
          if (!active()) return;
          const remaining = until - Date.now();
          if (remaining <= 0) void rotate();
          else timer = setTimeout(schedule, Math.min(remaining, 86_400_000));
        };
        schedule();
      } catch (error) {
        if (!active()) return;
        if (error instanceof ApiError && ['FORBIDDEN', 'UNAUTHENTICATED', 'EXPIRED'].includes(error.code)) return stop();
        fail('unconfirmed');
      }
    }
    // Suppress the discarded StrictMode mount before consuming an issuance ID.
    void Promise.resolve().then(rotate);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [session, stop, id, memberId, entitlementId, endsAt]);

  if (problem === 'expired') return <Status state="denied">Access expired. Ask reception for help.</Status>;
  if (problem) return <Status state="error">Pass unconfirmed. Ask reception to verify your visit.</Status>;
  if (!valid)
    return <Status state="loading">Checking your campus pass…</Status>;
  return <>
    {present(valid)}
    <small role="status">Rotating pass · Valid until {time(Date.parse(valid.expiresAt) < Date.parse(endsAt) ? valid.expiresAt : endsAt)} IST</small>
  </>;
}
