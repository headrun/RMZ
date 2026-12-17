import { useState } from 'react';
import { Action, Card, Field, ItemList, Status } from '@rmz/web-ui';
import { useFeedback } from './feedback';
import { count, RefreshRequired, type Actions, type Batch, type Issue, type Person } from './model';

type Props = { people: readonly Person[]; batch?: Batch; read: Actions['getEmployeeImport'] };

// A confirmed row identifies an employment, never its current entitlements.
// Join by the opaque ID and version from Identity, never by row number or name.
export function EmployeeRoster({ people, batch, read }: Props) {
  const [filter, setFilter] = useState('');
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<{ rows: Issue[]; cursor?: string }>();
  const { run, busy, message, show } = useFeedback();
  const byId = new Map(people.map(person => [person.id, person]));
  const matches = people.filter(person => (person.label + ' ' + person.id).toLowerCase().includes(filter.trim().toLowerCase()));
  const first = offset < matches.length ? offset : 0;
  const limit = 10;
  function load() {
    if (!batch) return;
    void run(async () => {
      const result = await read({ id: batch.importId, limit, cursor: page?.cursor });
      if (result.importId !== batch.importId || result.version !== batch.version || result.state !== 'COMMITTED'
          || (result.nextCursor && result.nextCursor === page?.cursor)) throw new RefreshRequired();
      setPage({ rows: result.rows, cursor: result.nextCursor });
    });
  }
  function summary(person: Person) {
    return <><strong>{person.label}</strong> · {person.codeEligible ? 'Eligible for a code' : 'Code unavailable'}
      <p className="rmz-hint">{person.id}</p></>;
  }
  return <Card title={page ? 'Confirmed batch rows' : 'Active roster'}
    description="Use the employee reference to verify a recipient. Names and contact details stay hidden.">
    {message}
    {batch && <div className="rmz-actions">
      {(!page || page.cursor) && <Action tone="secondary" busy={busy} onClick={load}>
        {page ? 'Next batch rows' : 'Match batch rows'}
      </Action>}
      {page && <Action disabled={busy} tone="secondary" onClick={() => { setPage(undefined); show(undefined); }}>
        Show active roster
      </Action>}
    </div>}
    {page ? <ItemList>{page.rows.map(row => {
      const person = row.employmentId && byId.get(row.employmentId);
      return <div key={row.rowId}>Row {count(row.position)} · {row.skipped ? 'Skipped'
        : !row.issue && person && row.version === person.expectedVersion ? summary(person) : 'No current roster match'}</div>;
    })}</ItemList> : <>
      {people.length > 1 && <Field type="search" autoComplete="off" label="Find an active employee" value={filter}
        onChange={event => { setFilter(event.target.value); setOffset(0); }} />}
      {!matches.length && <Status state="empty">{people.length ? 'No matching employees.' : 'No active employees on the roster.'}</Status>}
      <ItemList>{matches.slice(first, first + limit).map(person => <div key={person.id}>{summary(person)}</div>)}</ItemList>
      {matches.length > limit && <div className="tenant-row">
        <Action tone="secondary" disabled={!first} onClick={() => setOffset(first - limit)}>Previous roster page</Action>
        <span>{first + 1}–{Math.min(first + limit, matches.length)} of {count(matches.length)}</span>
        <Action tone="secondary" disabled={first + limit >= matches.length} onClick={() => setOffset(first + limit)}>Next roster page</Action>
      </div>}
    </>}
  </Card>;
}
