import { useEffect, useEffectEvent, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ApiError } from '@rmz/api-clients';
import { operations, type Input, type Output } from '@rmz/contracts';
import { Action, Card, CardGrid, Field, ItemList, Status } from '@rmz/web-ui';
import { collectIssues, count, sheet, type Assignment, type Batch, type Employee, type ImportSource, type Issue, type Portal } from './model';
import { Metrics, useFeedback } from './feedback';
import { EmployeeRoster } from './roster';

const modes = { BULK: 'Upload CSV', INDIVIDUAL: 'One employee', CODES: 'Login codes' } as const;
const reasons = { DUPLICATE: 'Duplicate details', INVALID: 'Check required fields', REVIEW: 'Site review required' };
type Mode = keyof typeof modes;
type Resolution = Input<'resolveImportRow'>['resolution'];

function fields(form: HTMLFormElement): Employee {
  const data = new FormData(form);
  return { employeeNumber: String(data.get('number')).trim(), name: String(data.get('person')).trim(),
    workEmail: String(data.get('address')).trim() };
}

function EmployeeFields({ hint }: { hint?: string }) {
  return <>
    <Field label="Employee number" name="number" maxLength={128} required />
    <Field label="Full name" name="person" maxLength={128} required />
    <Field label="Work email" name="address" type="email" maxLength={254} required hint={hint} />
  </>;
}

export function Onboarding({ sample, can, actions, assignment, roster, onCommitted, employeeLogin,
  opening, acknowledgeImport, onOpened, onUnconfirmed }: Portal & {
  employeeLogin?: ReactNode;
  onCommitted: (batch: Batch) => void;
  opening?: string;
  acknowledgeImport?: () => Promise<void>;
  onOpened: () => void;
  onUnconfirmed?: (ending?: string) => void;
}) {
  const domain: Assignment['approvedDomain'] = assignment.pilot && !sample ? assignment.approvedDomain : undefined;
  const addressHint = domain ? 'Use @' + domain + ' for enrolment or @example.invalid for practice.'
    : sample || assignment.pilot ? 'Use only fictional work email addresses ending in @example.invalid.' : undefined;
  const allowed = (address: string) => {
    if (!addressHint) return true;
    const parts = address.toLowerCase().split('@');
    return parts.length === 2 && (address.endsWith('@example.invalid') || (!!domain && parts[1] === domain));
  };
  const [mode, setMode] = useState<Mode>('BULK');
  // The import lookup intentionally omits the original source and all contact
  // data. Never infer an invitation from the last open form after a restart.
  const [reopened, setReopened] = useState(false);
  const [batch, setBatch] = useState<Batch>();
  const [receipt, setReceipt] = useState<Output<'confirmEmployeeImport'>>();
  const [issues, setIssues] = useState<Issue[]>([]);
  const [selected, select] = useState<Issue>();
  const [unknown, setUnknown] = useState<string>();
  const [refresh, setRefresh] = useState<string>();
  const [page, setPage] = useState(0);
  const { run, show, busy, message } = useFeedback();
  const summary = useRef<HTMLHeadingElement>(null);
  const reload = useRef<HTMLButtonElement>(null);
  const warning = useId();
  const needed = can('importEmployees') && can('getEmployeeImport');
  const codeOnly = mode === 'CODES';

  const restore = useEffectEvent(reopen);
  useEffect(() => {
    if (opening && needed) restore(opening);
  }, [opening, needed]);
  useEffect(() => {
    if (batch && !opening) summary.current?.focus();
  }, [batch, opening]);
  const failedRead = !!opening && !!message && !busy;
  useEffect(() => {
    if (failedRead) reload.current?.focus();
  }, [failedRead]);

  async function review(next: Batch, acknowledge?: () => Promise<void>) {
    setRefresh(next.importId);
    const rows = await collectIssues(next, actions.getEmployeeImport);
    // Retain the journal reference until every page of this exact recovery
    // batch is verified. Keep the workspace covered if acknowledgement fails.
    if (acknowledge) await acknowledge();
    setBatch(next);
    if (next.state === 'COMMITTED') onCommitted(next);
    setIssues(rows);
    select(undefined);
    setPage(0);
    setRefresh(undefined);
  }

  async function write<T>(operation: (key: string) => Promise<T>) {
    const key = crypto.randomUUID();
    try { return await operation(key); }
    catch (error) {
      // Only an initial import can supply a recovery batch at startup. Keep
      // row edits and confirmations beside the batch we already have.
      const recoverImport = batch ? undefined : onUnconfirmed;
      if (error instanceof ApiError && error.retry === 'LOOKUP') {
        if (recoverImport) recoverImport(key.slice(-8));
        else setUnknown(key);
      } else if (error instanceof ApiError && recoverImport &&
          ('stage' in error || error.code === 'UNAVAILABLE' || error.code === 'IDEMPOTENCY_CONFLICT')) {
        // A blocked reservation may belong to another tab. Only the journal
        // can identify the original request. Do not show the unused key.
        recoverImport();
      } else if (batch) setRefresh(batch.importId);
      throw error;
    }
  }

  async function start(source: ImportSource) {
    const invalid = source.kind === 'BULK' ? source.rows.findIndex(row => !!row.workEmail && !allowed(row.workEmail)) : -1;
    if (addressHint && (invalid >= 0 || (source.kind === 'INDIVIDUAL' && !allowed(source.employee.workEmail)))) {
      show({ state: 'error', text: (invalid >= 0 ? 'Check row ' + count(invalid + 1) + '. ' : '') + addressHint });
      return;
    }
    const input = { source, batchRef: crypto.randomUUID() };
    if (!operations.importEmployees.input.safeParse(input).success) {
      show({ state: 'error', text: 'Check the employee details or choose a count from 1 to 4,000.' });
      return;
    }
    setReopened(false);
    const next = await write(idempotencyKey => actions.importEmployees({ input, idempotencyKey }));
    await review(next);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (unknown || refresh || busy) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    void run(async () => {
      if (mode === 'INDIVIDUAL') return start({ kind: mode, employee: fields(form) });
      if (mode === 'CODES') return start({ kind: mode, count: Number(data.get('count')) });
      const file = data.get('file');
      if (!(file instanceof File) || !file.size || file.size > 8 * 1024 * 1024) {
        show({ state: 'error', text: 'Choose a non-empty CSV up to 8 MB.' });
        return;
      }
      let source: ImportSource;
      try { source = sheet(await file.text()); }
      catch {
        show({ state: 'error', text: 'Check the column names, quoting and row count against the CSV template.' });
        return;
      }
      await start(source);
    });
  }

  function resolve(rows: Issue[], resolution: Resolution) {
    if (!batch || unknown || refresh || busy || !can('resolveImportRow')) return;
    void run(async () => {
      if (addressHint && resolution.action === 'CORRECT' && !allowed(resolution.employee.workEmail)) {
        show({ state: 'error', text: addressHint });
        return;
      }
      let latest = batch;
      for (const row of rows) {
        const input = { id: latest.importId, expectedVersion: latest.version, rowId: row.rowId, resolution };
        if (!operations.resolveImportRow.input.safeParse(input).success) {
          show({ state: 'error', text: 'Enter a valid employee number, name and work email.' });
          return;
        }
        const previous = latest;
        latest = await write(idempotencyKey => actions.resolveImportRow({ input, idempotencyKey }));
        if (latest.importId !== previous.importId || latest.version <= previous.version || latest.state !== 'REVIEW') {
          setRefresh(batch.importId);
          throw new Error('Incorrect import response.');
        }
      }
      await review(latest);
      show({ state: 'success', text: count(latest.ready) + ' ready. ' + count(latest.issues)
        + (latest.issues === 1 ? ' issue remaining.' : ' issues remaining.') });
    });
  }

  function confirm() {
    if (!batch || unknown || refresh || busy || !can('confirmEmployeeImport') || batch.issues || !batch.ready || batch.state !== 'REVIEW') return;
    void run(async () => {
      const result = await write(idempotencyKey => actions.confirmEmployeeImport({
        idempotencyKey, input: { id: batch.importId, expectedVersion: batch.version },
      }));
      if (result.importId !== batch.importId || result.version <= batch.version || result.state !== 'COMMITTED'
          || result.ready !== batch.ready || result.codesAvailable + result.invitationsQueued !== batch.ready) {
        setRefresh(batch.importId);
        throw new Error('Check the original batch.');
      }
      onCommitted(result);
      setReceipt(result);
      setBatch(result);
    });
  }

  function reopen(id: string) {
    void run(async () => {
      const record = await actions.getEmployeeImport({ id });
      if (record.importId !== id || (opening && opening !== id)) throw new Error('Wrong batch.');
      if (batch?.importId !== record.importId) setReopened(true);
      await review(record, opening ? acknowledgeImport : undefined);
      setUnknown(undefined);
      if (opening) onOpened();
    });
  }

  if (!needed) return <Status state="denied">Your assignment does not include employee imports. Contact a site administrator.</Status>;
  if (opening) return <div className="tenant-stack">
    {failedRead ? <>
      <Status state="error" id={warning}>We couldn’t verify the original batch. Reload it or contact campus support.
        Do not submit another import.</Status>
      <p className="rmz-hint">Batch reference · {opening}</p>
      <div><Action ref={reload} aria-describedby={warning} onClick={() => reopen(opening)}>Reload batch</Action></div>
    </> : <Status state="loading">Checking the original batch…</Status>}
  </div>;

  return <div className="tenant-stack">
    {message}
    {unknown && <Card title="Check the last submission" description="Do not send the batch again. Ask campus support to reconcile it if the outcome remains unknown.">
      <Action busy={busy} disabled={!can('getIdentityOperation')} onClick={() => void run(async () => {
        const check = await actions.getIdentityOperation({ id: unknown });
        if (check.operationId === unknown && check.state === 'COMMITTED' && check.resultRef
            && (!batch || check.resultRef === batch.importId)) {
          const result = await actions.getEmployeeImport({ id: check.resultRef });
          if (result.importId !== check.resultRef || result.version < check.version) throw new Error('Wrong batch.');
          await review(result);
          setUnknown(undefined);
        } else {
          show({ state: 'pending', text: 'The submission still needs review. Give campus support the reference ending shown below.' });
        }
      })}>Check original status</Action>
      <p>Operation reference ending in {unknown.slice(-8)}</p>
    </Card>}
    {refresh && !unknown && !busy && <Action tone="secondary" onClick={() => reopen(refresh)}>Reload batch</Action>}
    {!batch ? <CardGrid>
      <Card title="Add employees" description={sample ? 'Use synthetic details only. No invitations will leave this preview.' : 'Start with a file, one person or a batch of contact-free codes.'}>
        <fieldset disabled={busy || !!unknown || !!refresh} className="tenant-stack">
          <div className="tenant-switch" role="group" aria-label="Onboarding method">
            {(Object.keys(modes) as Mode[]).map(id =>
              <Action key={id} tone={id === mode ? 'primary' : 'secondary'} aria-pressed={mode === id}
                onClick={() => { setMode(id); show(undefined); }}>{modes[id]}</Action>)}
          </div>
          <form key={mode} className="tenant-stack" autoComplete="off" onSubmit={submit}>
            {mode === 'BULK' && <>
              <Field type="file" name="file" accept=".csv,text/csv" label="Employee list" required
                hint="CSV · 1–4,000 employees · up to 8 MB" />
              <a href="data:text/csv;charset=utf-8,employeeNumber%2Cname%2CworkEmail%0D%0A" download="employee-template.csv">Download CSV template</a>
            </>}
            {mode === 'INDIVIDUAL' && <EmployeeFields hint={addressHint} />}
            {mode === 'CODES' && <Field label="Number of login codes" name="count" type="number" min={1} max={4000}
              required defaultValue={domain ? 1 : 4000} hint="No names, employee numbers, phones or emails are collected." />}
            <Action busy={busy} type="submit">Review {codeOnly ? 'codes' : mode === 'BULK' ? 'file' : 'employee'}</Action>
          </form>
        </fieldset>
        {assignment.importRef && <Action tone="secondary" disabled={!!unknown || !!refresh || busy} onClick={() => reopen(assignment.importRef!)}>Reopen last batch</Action>}
      </Card>
      <div className="tenant-stack">
        {employeeLogin && !busy && !unknown && !refresh && <div key={mode}>{employeeLogin}</div>}
        {sample && mode === 'BULK' && <Card title="Try a sample import" className="tenant-highlight"
          description="Practise resolving a batch before you invite anyone.">
          <Metrics rows={[['Employees', '4,000'], ['Rows to check', 12]]} />
          <Action disabled={!!unknown || !!refresh} busy={busy} onClick={() => void run(() => start(sample()))}>Review 4,000 sample rows</Action>
        </Card>}
        {assignment.pilot && <Card title="Find a batch" description="Resume a review or open an earlier confirmation with its batch reference.">
          <form className="tenant-stack" autoComplete="off" onSubmit={event => {
            event.preventDefault();
            const id = String(new FormData(event.currentTarget).get('batch')).trim();
            if (!unknown && !refresh && id) reopen(id);
          }}>
            <Field label="Batch reference" name="batch" maxLength={128} required />
            <Action type="submit" tone="secondary" busy={busy} disabled={!!unknown || !!refresh}>Open batch</Action>
          </form>
        </Card>}
        <Card title="Company sign-up" description={domain
          ? 'Review and confirm your list first. Only eligible employees on the active roster can receive a private employer code. A matching domain alone does not grant access.'
          : assignment.pilot
          ? 'This pilot accepts the invited tester only. Domain enrolment and batch code handout are unavailable.'
          : 'Employees can verify a work email from an approved company domain. The campus applies its verification level (1, 2 or 3). Ambiguous matches need site review.'} />
      </div>
    </CardGrid> : <>
      <Card title={<span ref={summary} tabIndex={-1}>{batch.state === 'COMMITTED' ? 'Batch recorded' : 'Review batch'}</span>}
        description={batch.state === 'COMMITTED' ? undefined : 'Resolve or skip every flagged row before confirming.'}>
        <Metrics rows={[[!reopened && codeOnly ? 'Code slots' : 'Total rows', count(batch.issues + batch.ready + batch.skipped)],
          ['Ready', count(batch.ready)], ['Issues', count(batch.issues)], ['Skipped', count(batch.skipped)]]} />
        <p className="rmz-hint">Batch reference · {batch.importId}</p>
        <progress aria-label="Ready to confirm" value={batch.ready} max={batch.issues + batch.ready + batch.skipped || 1} />
        {batch.state === 'COMMITTED' ? <Status state="success">
          {receipt ? receipt.codesAvailable ? count(receipt.codesAvailable)
            + (receipt.codesAvailable === 1 ? ' contact-free code slot available.' : ' contact-free code slots available.')
            + (assignment.pilot && !domain ? ' Batch code handout is disabled in this pilot.' : ' Use private handout for individual codes.')
            : count(receipt.invitationsQueued) + (receipt.invitationsQueued === 1 ? ' invitation queued.' : ' invitations queued.') + (assignment.pilot ? ' Test queue only. No email is sent.' : ' Delivery and failure counts are awaiting a notification report.')
            : 'This batch is already committed. Check the original receipt for dispatch details.'}
        </Status> : <div className="tenant-row">
          {issues.length > 0 ? <Action tone="secondary" busy={busy} disabled={!can('resolveImportRow') || !!unknown || !!refresh}
            onClick={() => resolve(issues, { action: 'SKIP' })}>Skip all {count(issues.length)} issues</Action>
            : <Action busy={busy} disabled={!batch.ready || !can('confirmEmployeeImport') || !!unknown || !!refresh}
              onClick={confirm}>{reopened ? 'Confirm batch (' + count(batch.ready) + ')' : codeOnly
                ? 'Confirm ' + count(batch.ready) + (batch.ready === 1 ? ' code slot' : ' code slots')
                : 'Queue ' + count(batch.ready) + (batch.ready === 1 ? ' invitation' : ' invitations')}</Action>}
        </div>}
        {batch.state === 'COMMITTED' && assignment.pilot && can('offboardEmployee') &&
          <a href="#departures">Review employees in Departures</a>}
        <div className="tenant-row"><Action tone="secondary" disabled={busy || !!unknown || !!refresh}
          onClick={() => { setBatch(undefined); setReceipt(undefined); setIssues([]); select(undefined); show(undefined); }}>
          {batch.state === 'COMMITTED' ? 'Start another batch' : 'Choose another source'}
        </Action></div>
      </Card>
      {!!issues.length && <Card title="Rows to check" description="Personal details stay hidden. Enter the complete corrected record or skip a row.">
        <ItemList>{issues.slice(page, page + 6).map(row => <div key={row.rowId} className="tenant-stack">
          <div className="tenant-row">
            <div><strong>Row {count(row.position)}</strong><p className="rmz-hint">{reasons[row.issue!]}</p></div>
            <div className="rmz-actions">
              {row.issue !== 'REVIEW' && <Action tone="secondary" aria-label={'Correct row ' + row.position}
                disabled={busy || !!unknown || !!refresh || !can('resolveImportRow')} aria-expanded={row === selected}
                onClick={() => select(row === selected ? undefined : row)}>Correct</Action>}
              <Action tone="secondary" aria-label={'Skip row ' + row.position}
                disabled={busy || !!unknown || !!refresh || !can('resolveImportRow')} onClick={() => resolve([row], { action: 'SKIP' })}>Skip</Action>
            </div>
          </div>
          {row === selected && <form autoComplete="off" className="tenant-stack" onSubmit={e => {
            e.preventDefault(); resolve([row], { action: 'CORRECT', employee: fields(e.currentTarget) });
          }}>
            <EmployeeFields hint={addressHint} /><Action type="submit" busy={busy} disabled={!!unknown || !!refresh}>Save correction</Action>
          </form>}
        </div>)}</ItemList>
        {issues.length > 6 && <div className="tenant-row">
          <Action tone="secondary" disabled={page === 0 || busy} onClick={() => { select(undefined); setPage(page - 6); }}>Previous issues</Action>
          <span>{page + 1}–{Math.min(page + 6, issues.length)} of {count(issues.length)}</span>
          <Action tone="secondary" disabled={page + 6 >= issues.length || busy} onClick={() => { select(undefined); setPage(page + 6); }}>Next issues</Action>
        </div>}
      </Card>}
    </>}
    {domain && roster?.state === 'ready' && can('offboardEmployee') && can('getEmployeeDeparture') &&
      <CardGrid>
        <EmployeeRoster key={batch?.importId} people={assignment.people} batch={batch?.state === 'COMMITTED' ? batch : undefined}
          read={actions.getEmployeeImport} />
        {batch?.state === 'COMMITTED' && employeeLogin}
      </CardGrid>}
  </div>;
}
