'use client';

import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError } from '../../../../packages/api-clients/src';
import { Action, Card, Field, Status, type StatusState } from '../../../../packages/web-ui/src';
import { instant, localTime } from '../../../../apps/web/rmz-portal/src/model';
import type { PilotSession } from '../../client';
import type { StaffCommand, StaffRoster } from '../../staff/contracts';
import type { StaffAccess } from './staff-api';

type Slot = StaffRoster['slots'][number];
type Decision = { action: 'REVOKE' } | ({ action: 'ASSIGN' } & NonNullable<Slot['assignment']>);
type Notice = { state: StatusState; text: string };
type Props = { session: Pick<PilotSession, 'signal' | 'revalidate' | 'close'>; access: StaffAccess };

function title(row: Slot) {
  const name = (text: string) => text.split('-').map(word => word[0].toUpperCase() + word.slice(1)).join(' ');
  return name(row.role) + (row.slotId.endsWith('-b-' + row.resource) ? ' B' : '') + ' · ' + name(row.resource);
}
const timeField = (ms: number) => new Date(ms + 330 * 60_000).toISOString().slice(0, 16);
const period = (shift: NonNullable<Slot['assignment']>) =>
  localTime(shift.startsAt) + ' – ' + localTime(shift.endsAt) + ' IST';

function failure(error: unknown): Notice {
  if (error instanceof ApiError) {
    if (error.code === 'UNKNOWN_OUTCOME') return { state: 'pending',
      text: 'Duty change unconfirmed. Check its status before making another change. If unresolved, contact site support with reference ' + error.correlationId + '.' };
    if (error.code === 'VERSION_CONFLICT') return { state: 'conflict',
      text: 'This duty changed. Refresh the roster and check the assignment.' };
    if (error.code === 'INVALID_INPUT') return { state: 'error',
      text: 'Check the start and end times and refresh the roster.' };
    if (error.code === 'RATE_LIMITED') return { state: 'error',
      text: 'Please wait before checking the roster again.' };
    if (error.code === 'FORBIDDEN') return { state: 'denied',
      text: 'Verification failed. Check employee eligibility and use a fresh authenticator code.' };
  }
  return { state: 'error', text: 'Could not verify the duty roster. Refresh before making another change.' };
}

export function StaffDuties({ session, access }: Props) {
  const [roster, show] = useState<StaffRoster>();
  const [station, select] = useState('');
  const [decision, review] = useState<Decision>();
  const [notice, report] = useState<Notice>();
  const [asOf, checked] = useState(0);
  const request = useRef<AbortController | undefined>(undefined);
  const code = useRef<HTMLInputElement>(null);
  const status = useRef<HTMLDivElement>(null);
  const picker = useRef<HTMLSelectElement>(null);
  const slot = roster?.slots.find(row => row.slotId === station);
  const busy = notice?.state === 'loading';
  const holder = (id: string) => roster?.members.find(member => member.employmentId === id)?.displayName;
  const live = () => !session.signal.aborted && !document.hidden && navigator.onLine;

  useLayoutEffect(() => {
    const clear = () => { if (code.current) code.current.value = ''; };
    const retire = () => {
      clear();
      request.current?.abort();
      request.current = undefined;
    };
    session.signal.addEventListener('abort', retire, { once: true });
    window.addEventListener('beforeprint', clear);
    window.addEventListener('blur', clear);
    return () => {
      session.signal.removeEventListener('abort', retire);
      window.removeEventListener('beforeprint', clear);
      window.removeEventListener('blur', clear);
      retire();
    };
  }, [session]);
  useLayoutEffect(() => {
    if (decision) code.current?.focus();
    else if (notice && notice.state !== 'loading') status.current?.focus();
  }, [decision, notice]);

  async function load(command?: StaffCommand) {
    if (request.current || !live()) return;
    const controller = new AbortController();
    const { signal } = controller;
    const current = () => request.current === controller && !signal.aborted && live();
    request.current = controller;
    show(undefined);
    review(undefined);
    report({ state: 'loading', text: command ? 'Verifying the duty change…' : 'Checking assignments…' });
    let confirmed = '';
    try {
      const verified = await session.revalidate(signal);
      if (!current()) return;
      if (!verified) return session.close();
      if (command) {
        const result = await access.change(command, signal);
        if (!current()) return;
        confirmed = result.action === 'ASSIGN' ? 'Duty assigned.' : 'Duty revoked.';
      }
      const { roster, recovered, asOf } = await access.open(signal);
      if (!current()) return;
      if (command) {
        const row = roster.slots.find(s => s.slotId === command.slotId);
        if (!row || row.revision <= command.expectedRevision || (row.revision === command.expectedRevision + 1 &&
            (row.lastOperationId !== command.operationId || (command.action === 'REVOKE' ? !!row.assignment
              : row.assignment?.employmentId !== command.employmentId || row.assignment.startsAt !== command.startsAt ||
                row.assignment.endsAt !== command.endsAt)))) throw new ApiError('UNAVAILABLE', 'staff');
      }
      if (recovered) {
        confirmed = recovered.action === 'ASSIGN' ? 'Previous assignment confirmed.' : 'Previous revocation confirmed.';
        select(recovered.slotId);
      }
      checked(asOf);
      show(roster);
      report({ state: 'success', text: (confirmed ? confirmed + ' ' : '') + 'Roster refreshed.' });
    } catch (error) {
      if (!current()) return;
      if (error instanceof ApiError && error.code === 'UNAUTHENTICATED') return session.close();
      const notice = failure(error);
      report({ ...notice, text: (confirmed ? confirmed + ' ' : '') + notice.text });
    } finally {
      if (request.current === controller) request.current = undefined;
    }
  }

  function prepare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!slot || slot.assignment || !live() || request.current) return;
    const data = new FormData(event.currentTarget);
    const employmentId = String(data.get('staffMember'));
    if (!holder(employmentId)) return;
    const start = Date.parse(String(data.get('startAt')) + '+05:30');
    const end = Date.parse(String(data.get('endAt')) + '+05:30');
    const now = Date.now();
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < now - 300_000 ||
        start > now + 7 * 86_400_000 || end <= Math.max(start, now) || end - start > 12 * 3_600_000) {
      report({ state: 'error', text: 'Choose a start now or within seven days and an end up to 12 hours later.' });
      return;
    }
    report(undefined);
    review({ action: 'ASSIGN', employmentId, startsAt: instant(String(data.get('startAt'))),
      endsAt: instant(String(data.get('endAt'))) });
  }

  function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const field = code.current;
    if (!field || !decision || !slot || request.current || !live() || !field.validity.valid) return;
    const totp = field.value;
    field.value = '';
    void load({ ...decision, slotId: slot.slotId, expectedRevision: slot.revision,
      operationId: crypto.randomUUID(), totp });
  }

  const selected = decision?.action === 'ASSIGN' ? decision : slot?.assignment;
  const empty = !roster?.members.length;
  return <Card title="Staff duties" description="Give a verified employee one time-limited duty. Each change requires a fresh authenticator code.">
    {notice && <Status state={notice.state} ref={status} tabIndex={-1}>{notice.text}</Status>}
    {!decision && <Action tone="secondary" onClick={() => void load()} disabled={busy}>
      {notice?.state === 'pending' ? 'Check duty status' : notice || roster ? 'Refresh roster' : 'Open duty roster'}
    </Action>}
    {roster && <>
      {!decision && <>
        <p className="rmz-hint">As of {localTime(new Date(asOf).toISOString())} IST</p>
        {!roster.slots.length ? <Status state="empty">No duty stations available.</Status> :
          <label className="ops-line">Duty station
            <select ref={picker} className="rmz-input" value={station}
              onChange={event => { select(event.currentTarget.value); report(undefined); }}>
              <option value="">Choose a duty</option>
              {roster.slots.map(row => <option key={row.slotId} value={row.slotId}>
                {title(row)} · {row.assignment ? 'Assigned' : 'Open'}
              </option>)}
            </select>
          </label>}
        {empty && <Status state="empty">No eligible employees. Check that the employee has verified their work email.</Status>}
      </>}
      {slot && <div className="ops-stack" key={slot.slotId}>
        <strong>{title(slot)}</strong>
        {selected && <>
          <p>{holder(selected.employmentId) ?? 'Employee no longer listed'} · {period(selected)}</p>
          {slot.assignment && !decision && <Action tone="danger" onClick={() => {
            report(undefined);
            review({ action: 'REVOKE' });
          }}>Revoke duty</Action>}
        </>}
        {!selected && !empty && <form className="ops-stack" autoComplete="off" onSubmit={prepare}>
          <p className="rmz-hint">Match the employee label shown in Customer → Me before assigning a duty.</p>
          <label className="ops-line">Verified employee
            <select name="staffMember" className="rmz-input" required defaultValue="">
              <option disabled value="">Choose an employee</option>
              {roster.members.map(row => <option key={row.employmentId} value={row.employmentId}>{row.displayName}</option>)}
            </select>
          </label>
          <Field label="Start (IST)" name="startAt" type="datetime-local" required defaultValue={timeField(asOf)}
            hint="Start now or within the next seven days." />
          <Field label="End (IST)" name="endAt" type="datetime-local" required defaultValue={timeField(asOf + 8 * 3_600_000)}
            hint="A shift can last up to 12 hours." />
          <Action type="submit">Review assignment</Action>
        </form>}
        {decision && <form className="ops-stack" autoComplete="off" onSubmit={confirm}>
          <p>{decision.action === 'REVOKE'
            ? 'End only this duty. The employee keeps their other access. Check any open custody transfers.'
            : 'Check this employee and station. The employee signs in separately to start the duty.'}</p>
          <Field ref={code} type="password" label="Fresh authenticator code" autoComplete="off"
            required inputMode="numeric" maxLength={8} pattern="[0-9]{8}"
            hint="Enter eight digits. Wait for a new code if you just used one." />
          <div className="rmz-actions">
            <Action type="submit" tone={decision.action === 'ASSIGN' ? 'primary' : 'danger'}>
              {decision.action === 'ASSIGN' ? 'Confirm assignment' : 'Confirm revocation'}
            </Action>
            <Action tone="secondary" onClick={() => {
              if (code.current) code.current.value = '';
              review(undefined);
              queueMicrotask(() => picker.current?.focus());
            }}>Cancel</Action>
          </div>
        </form>}
      </div>}
    </>}
  </Card>;
}
