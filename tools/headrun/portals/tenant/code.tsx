'use client';

import { useCallback, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError } from '@rmz/api-clients';
import { Action, Card, Dialog, Field, Status } from '@rmz/web-ui';
import type { Person } from '../../../../apps/web/tenant-portal/src/model';
import type { PilotSession } from '../../client';

type Phase = 'closed' | 'entry' | 'issuing' | 'sealed' | 'checking' | 'visible' | 'expired';
type Issuer = NonNullable<PilotSession['issueEmployerCode']>;
type Props = {
  issue: Issuer;
  session: Pick<PilotSession, 'signal' | 'revalidate' | 'refreshTenantAssignment'>;
  people: readonly Person[];
  tester: boolean;
};

// An employment reference selects a recipient. The host checks current eligibility.
// Keep the credential out of React props, query state, persisted forms and URLs.
export function EmployeeCode({ issue, session, people, tester }: Props) {
  const [recipient, setRecipient] = useState(tester && !people.length ? 'tester' : '');
  const eligible = people.filter(person => person.codeEligible && person.principal && session.refreshTenantAssignment);
  const selected = eligible.find(person => person.id === recipient);
  const label = tester && recipient === 'tester' ? 'the invited pilot employee' : selected?.label;
  const [phase, setPhase] = useState<Phase>('closed');
  const [notice, setNotice] = useState<string>();
  const [unknown, setUnknown] = useState<string>();
  const checking = useRef(false);
  const [expiry, setExpiry] = useState(0);
  const field = useRef<HTMLInputElement>(null);
  const display = useRef<HTMLElement>(null);
  const secret = useRef<{ code: string; version: number } | undefined>(undefined);
  const attempt = useRef<{ controller: AbortController; id: string; awaiting: boolean } | undefined>(undefined);
  const timer = useRef<number | undefined>(undefined);
  const clear = useCallback(() => {
    const active = attempt.current;
    attempt.current = undefined;
    checking.current = false;
    active?.controller.abort();
    window.clearTimeout(timer.current);
    secret.current = undefined;
    if (field.current) field.current.value = '';
    if (display.current) display.current.textContent = '';
  }, []);
  const dismiss = useCallback(() => {
    if (attempt.current?.awaiting) setUnknown(attempt.current.id);
    clear();
    setNotice(undefined);
    setPhase('closed');
  }, [clear, setNotice, setPhase]);

  useLayoutEffect(() => {
    if (!label && phase !== 'closed') dismiss();
  }, [label, phase, dismiss]);

  useLayoutEffect(() => {
    const hide = () => { if (document.hidden) dismiss(); };
    const events = ['hashchange', 'pagehide', 'offline', 'beforeprint', 'blur'];
    for (const name of events) window.addEventListener(name, dismiss);
    document.addEventListener('visibilitychange', hide);
    session.signal.addEventListener('abort', dismiss, { once: true });
    return () => {
      for (const name of events) window.removeEventListener(name, dismiss);
      document.removeEventListener('visibilitychange', hide);
      session.signal.removeEventListener('abort', dismiss);
      clear();
    };
  }, [clear, dismiss, session.signal]);

  function expire() {
    clear();
    setPhase('expired');
  }
  const live = () => !session.signal.aborted && !document.hidden && navigator.onLine;

  function generate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = field.current;
    if (!input || !label || phase !== 'entry' || attempt.current || !live() || !input.validity.valid) return;
    const current = { controller: new AbortController(), id: crypto.randomUUID(), awaiting: true };
    attempt.current = current;
    setPhase('issuing');
    setNotice(undefined);
    function failed(reason: unknown) {
      if (attempt.current !== current) return;
      clear();
      if (reason instanceof ApiError && ['INVALID_INPUT', 'FORBIDDEN', 'UNAUTHENTICATED', 'RATE_LIMITED'].includes(reason.code)) {
        setNotice(reason.code === 'RATE_LIMITED' ? 'Please wait before requesting another code.'
          : 'Verification failed. Check your sign-in and use the next code from your authenticator.');
        setPhase('entry');
      } else {
        setUnknown(current.id);
        setPhase('closed');
      }
    }
    try {
      const response = issue({ operationId: current.id, totp: input.value,
        ...(selected && { employmentId: selected.id }) }, current.controller.signal);
      void response.then(result => {
        if (attempt.current !== current || !live()) return;
        current.awaiting = false;
        const deadline = Date.parse(result.expiresAt);
        const remaining = deadline - Date.now();
        setUnknown(undefined);
        if (!Number.isFinite(remaining) || remaining <= 0) return expire();
        secret.current = { code: result.code, version: result.version };
        setExpiry(deadline);
        timer.current = window.setTimeout(expire, Math.min(remaining, 600_000));
        setPhase('sealed');
      }).catch(failed);
    } catch (error) {
      failed(error);
    } finally {
      input.value = '';
    }
  }

  async function reveal() {
    const current = attempt.current;
    if (!current || current.awaiting || checking.current || phase !== 'sealed' || !secret.current) return;
    if (Date.now() >= expiry) return expire();
    checking.current = true;
    setPhase('checking');
    const signal = current.controller.signal;
    // S01 advances the employment version once on issue. Reject a changed
    // target or any subsequent issuance, including one in another tab.
    const issuedVersion = secret.current.version;
    const allowed = selected && session.refreshTenantAssignment
      ? await session.refreshTenantAssignment(signal).then(({ assignment }) =>
        assignment.approvedDomain && issuedVersion === selected.expectedVersion + 1 &&
          assignment.people.some(person => person.id === selected.id && person.principal === selected.principal &&
            person.expectedVersion === issuedVersion && person.codeEligible)).catch(() => false)
      : recipient === 'tester' && await session.revalidate(signal).catch(() => false);
    if (attempt.current !== current) return;
    if (!allowed || !live() || !display.current || !secret.current) {
      dismiss();
      setNotice('The recipient could not be verified. Refresh the roster before issuing another code.');
      return;
    }
    if (Date.now() >= expiry) return expire();
    display.current.textContent = secret.current.code;
    secret.current = undefined;
    setPhase('visible');
  }

  useLayoutEffect(() => {
    if (phase === 'visible') display.current?.focus();
  }, [phase]);

  if (!tester && !eligible.length) return <Status state="empty">No active employees are eligible for a sign-in code.</Status>;
  return <Card title="Employee sign-in code"
    description={people.length ? 'Match the employee reference with the confirmed batch before handing over a code.'
      : 'Give the invited pilot employee one sign-in without a phone or email.'}>
    {!!people.length && <label>Code recipient
      <select className="rmz-input" value={label ? recipient : ''} disabled={phase !== 'closed' || !!unknown}
        onChange={event => { setRecipient(event.target.value); setNotice(undefined); }}>
        <option value="">Choose a recipient</option>
        {tester && <option value="tester">Invited pilot employee</option>}
        {eligible.map(person => <option key={person.id} value={person.id}>{person.label} · {person.id}</option>)}
      </select>
    </label>}
    {phase === 'closed' && notice && <Status state="denied">{notice}</Status>}
    {unknown && <Status state="pending">Issuance is unconfirmed. Do not retry the original request.
      Check with site support or deliberately replace the code. Reference {unknown}</Status>}
    <div><Action disabled={!label} onClick={() => { if (live() && label) { setNotice(undefined); setPhase('entry'); } }}>
      {unknown ? 'Replace unavailable code' : 'Issue employee code'}
    </Action></div>
    <Dialog title="One-use employee code" open={phase !== 'closed'} onDismiss={dismiss}>
      <div className="tenant-stack">
        {(phase === 'entry' || phase === 'issuing') && <form className="tenant-stack" autoComplete="off" onSubmit={generate}>
          <p>Anyone who sees this code can sign in as <strong>{label}</strong>.
            A new code replaces the previous one and expires in ten minutes. Nothing is sent automatically.</p>
          {notice && <Status state="denied">{notice}</Status>}
          <Field ref={field} label="Fresh authenticator code" required autoComplete="off" type="password"
            inputMode="numeric" pattern="[0-9]{8}" maxLength={8} disabled={phase === 'issuing'}
            hint="Enter eight digits. If you just signed in, wait for the next code." />
          <Action type="submit" busy={phase === 'issuing'}>{unknown ? 'Generate replacement' : 'Generate one-use code'}</Action>
        </form>}
        {phase === 'expired' && <Status state="locked">The code has expired. Close this window to start again.</Status>}
        {(phase === 'sealed' || phase === 'checking' || phase === 'visible') && <>
          <Status state="default">Issued for {label}. Expires {new Date(expiry).toLocaleString('en-IN', {
            timeZone: 'Asia/Kolkata',
          })} IST. Closing this window removes the code from view.</Status>
          <p>Show it privately to the employee. In Customer, choose <strong>Use an employer code</strong> and enter the code once.</p>
          <code className="tenant-credential" ref={display} hidden={phase !== 'visible'} tabIndex={0}
            onCopy={event => event.preventDefault()} onCut={event => event.preventDefault()} onDragStart={event => event.preventDefault()} />
          {phase === 'visible' ? <Action onClick={dismiss}>Hide and finish</Action>
            : <Action busy={phase === 'checking'} onClick={() => void reveal()}>Reveal once</Action>}
        </>}
      </div>
    </Dialog>
  </Card>;
}
