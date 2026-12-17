import { useRef, useState } from 'react';
import { Action, Card, CardGrid, Detail, Field, ItemList, Status } from '@rmz/web-ui';
import { count, type Batch, type Departure, type Person, type Portal } from './model';
import { feedback, useFeedback } from './feedback';

type Row = { result?: Departure; reference: string; error?: string; label?: string };
const labels = { DENIED: 'Denied', PENDING: 'Pending', VERIFIED: 'Verified', NOT_APPLICABLE: 'Not applicable' };

export function Departures({ assignment, actions, can, onDenied, latest, roster }: Portal & { latest?: Batch; onDenied: (id: string) => void }) {
  const [selected, setSelected] = useState<Person[]>([]);
  const [review, setReview] = useState(false);
  const [rows, setRows] = useState<Map<string, Row>>(new Map());
  const [loaded, setLoaded] = useState<{ batch: Batch; next?: string; people: Person[] }>();
  const current = loaded?.batch.importId === latest?.importId && loaded?.batch.version === latest?.version ? loaded : undefined;
  const rosterIds = new Set(assignment.people.map(person => person.id));
  const people = [...assignment.people, ...(loaded?.people ?? []).filter(person => !rosterIds.has(person.id))];
  const checking = !!roster && roster.state !== 'ready';
  const { busy, run, message, show } = useFeedback();
  const heading = useRef<HTMLSpanElement>(null);
  const focus = () => requestAnimationFrame(() => heading.current?.focus());
  const available = people.filter(p => !rows.has(p.id));
  const versions = new Map(available.map(p => [p.id, p.expectedVersion]));
  const chosen = selected.filter(p => versions.get(p.id) === p.expectedVersion);
  const changed = chosen.length !== selected.length;
  const [filter, setFilter] = useState('');
  const [first, setFirst] = useState(0);
  const visible = filter ? available.filter(person =>
    (person.id + ' ' + person.label).toLowerCase().includes(filter.toLowerCase())) : available;

  const offset = Math.min(first, Math.max(0, Math.floor((visible.length - 1) / 100) * 100));
  function load(batch: Batch) {
    if (review || (current && !current.next)) return;
    void run(async () => {
      const result = await actions.getEmployeeImport({ id: batch.importId, limit: 100, cursor: current?.next });
      if (result.importId !== batch.importId || result.version !== batch.version || result.state !== 'COMMITTED'
          || (result.nextCursor && result.nextCursor === current?.next)) {
        show({ state: 'error', text: 'Unable to verify this batch. Open the original confirmation in Onboarding.' });
        return;
      }
      const known = new Set(people.map(person => person.id));
      const next = loaded?.people.slice() ?? [];
      for (const row of result.rows) {
        if (!row.employmentId || row.version === undefined || row.skipped || row.issue || known.has(row.employmentId)
            || (assignment.pilot && row.employmentId === 'employment-headrun')) continue;
        known.add(row.employmentId);
        next.push({ id: row.employmentId, expectedVersion: row.version, label: 'Batch row ' + row.position });
      }
      const firstNew = available.length;
      setFirst(Math.floor(firstNew / 100) * 100);
      setLoaded({ batch, people: next, next: result.nextCursor });
      setFilter('');
    });
  }

  function record(id: string, row: Row) {
    if (row.result && row.result.employmentId !== id) throw new Error('Wrong employment.');
    setRows(previous => new Map(previous).set(id, { ...row, label: previous.get(id)?.label ?? people.find(p => p.id === id)?.label }));
    if (row.result?.localAccess === 'DENIED') {
      onDenied(id);
      setSelected(previous => previous.filter(person => person.id !== id));
    }
  }

  function submit() {
    if (!review || !can('offboardEmployee') || changed || checking || !selected.length) return;
    void run(async () => {
      for (const person of selected) {
        const reference = crypto.randomUUID();
        try {
          const result = await actions.offboardEmployee({ idempotencyKey: reference,
            input: { id: person.id, expectedVersion: person.expectedVersion } });
          record(person.id, { reference, result });
        } catch (error) {
          record(person.id, { reference, error: feedback(error).text });
        }
      }
      setSelected([]);
      setFilter('');
      setFirst(0);
      setReview(false);
      roster?.refresh();
      focus();
    });
  }

  function refresh(id: string, row: Row) {
    void run(async () => {
      if (!row.result) {
        const status = await actions.getIdentityOperation({ id: row.reference });
        if (status.operationId !== row.reference || status.state !== 'COMMITTED' || status.resultRef !== id) {
          record(id, { ...row, error: 'Access denial remains unverified. Contact site support before any new submission.' });
          return;
        }
      }
      const result = await actions.getEmployeeDeparture({ id });
      if (row.result && result.version < row.result.version) throw new Error('Outdated status.');
      record(id, { reference: row.reference, result });
      roster?.refresh();
    });
  }

  if (!can('offboardEmployee') || !can('getEmployeeDeparture')) {
    return <Status state="denied">Ask the appointed tenant administrator to review departures for this team.</Status>;
  }
  return <div className="tenant-stack">
    {message}
    <Card title={<span ref={heading} tabIndex={-1}>{review ? 'Review departures' : 'Select employees'}</span>}
      description={review ? 'Confirm once to request removal for these employments. Other employments and audit history remain intact.'
        : 'Review employment references from ' + assignment.team + '. To change a single duty, contact site administration.'}>
      {!review && assignment.pilot && can('getEmployeeImport') && (latest ? <>
        <p className="rmz-hint">Latest batch · {latest.importId}</p>
        {(!current || current.next) && <Action tone="secondary" busy={busy} onClick={() => load(latest)}>
          {current ? 'Load more employees' : 'Load employees from last batch'}
        </Action>}
      </> : <p>Confirm or reopen a batch in <a href="#onboarding">Onboarding</a> to load its employees.</p>)}
      {!busy && !checking && changed && <Status state="conflict">The roster changed. Review your selection again before confirming.</Status>}
      {!review && available.length > 1 && <Field type="search" label="Find a row or employment reference"
        value={filter} onChange={event => { setFilter(event.target.value); setFirst(0); }} />}
      {!review && available.length > 0 && !visible.length && <Status state="empty">No matching employees loaded.</Status>}
      {!review && available.length === 0 && <Status state="empty">No employees available for selection.</Status>}
      {!review && visible.length > 100 && <div className="tenant-row">
        <Action tone="secondary" disabled={!offset || busy} onClick={() => setFirst(offset - 100)}>Previous employees</Action>
        <span>{offset + 1}–{Math.min(offset + 100, visible.length)} of {count(visible.length)} loaded</span>
        <Action tone="secondary" disabled={offset + 100 >= visible.length || busy}
          onClick={() => setFirst(offset + 100)}>Next employees</Action>
      </div>}
      <ItemList>{(review ? selected : visible.slice(offset, offset + 100)).map(person =>
        <label className="tenant-check" key={person.id}>
          {!review && <input type="checkbox" checked={chosen.some(p => p.id === person.id)} disabled={busy || checking} onChange={event => {
            setSelected(event.target.checked ? [...chosen, person] : chosen.filter(p => p.id !== person.id));
          }} />}
          {person.label} · {person.id}
        </label>)}</ItemList>
      {review && <Status state="pending">Request access withdrawal for {count(selected.length)} selected {selected.length === 1 ? 'employment' : 'employments'}. Check the verified result for each employment. Legacy access, bookings and benefits need separate checks.</Status>}
      <div className="rmz-actions">
        {review ? <>
          <Action tone="danger" busy={busy} disabled={checking || changed || !selected.length} onClick={submit}>Confirm {count(selected.length)} {selected.length === 1 ? 'departure' : 'departures'}</Action>
          <Action tone="secondary" disabled={busy} onClick={() => { setSelected(chosen); setReview(false); focus(); }}>Back to selection</Action>
        </> : !!available.length && <Action disabled={!chosen.length || busy || checking} onClick={() => { setSelected(chosen); setReview(true); focus(); }}>
          Review departures ({count(chosen.length)})
        </Action>}
      </div>
    </Card>
    {assignment.pilot && !review && <Card title="Check a prior departure" description="Read a known departure without sending a new request.">
      <form autoComplete="off" className="tenant-stack" onSubmit={event => {
        event.preventDefault();
        const id = String(new FormData(event.currentTarget).get('employment')).trim();
        if (!id || id === 'employment-headrun') {
          show({ state: 'denied', text: 'Choose an employment reference from a confirmed batch or the active roster.' });
          return;
        }
        void run(async () => {
          const result = await actions.getEmployeeDeparture({ id });
          if (result.version < (rows.get(id)?.result?.version ?? 0)) throw new Error('Outdated status.');
          record(id, { reference: id, result });
          roster?.refresh();
        });
      }}>
        <Field name="employment" label="Employment reference" required maxLength={128} />
        <Action type="submit" tone="secondary" busy={busy}>Find departure</Action>
      </form>
    </Card>}
    {!!rows.size && <>
      <h2 role="status">{count(rows.size)} {rows.size === 1 ? 'departure record' : 'departure records'}</h2>
      <CardGrid>{[...rows].map(([id, row]) =>
        <Card key={id} title={row.label ?? 'Employment'} description={id}>
          {row.result ? <>
            <Detail items={[
              { label: 'Local access', value: labels[row.result.localAccess] },
              { label: 'Legacy denial', value: labels[row.result.legacyDenial] },
              { label: 'Cancellations', value: labels[row.result.cancellations] },
              { label: 'Bay and inventory return', value: labels[row.result.inventoryRestoration] },
              { label: 'Refunds', value: 'Check with Finance' },
            ]} />
            {row.result.legacyDenial === 'PENDING' && <Status state="pending">Keep access blocked. Operations must verify legacy denial.</Status>}
          </> : <Status state="pending">Unverified. {row.error} Operation reference · {row.reference}</Status>}
          <Action tone="secondary" aria-label={'Check departure for ' + id} busy={busy}
            disabled={!row.result && !can('getIdentityOperation')} onClick={() => refresh(id, row)}>Check status</Action>
        </Card>)}</CardGrid>
    </>}
  </div>;
}
