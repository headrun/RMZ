'use client';

import { ApiError } from '@rmz/api-clients';
import { Action, Status } from '@rmz/web-ui';
import { useState, type ReactNode } from 'react';

export function ReadState({ query, back }: {
  query: { error: Error | null; refetch: () => Promise<unknown> }; back?: ReactNode;
}) {
  const error = query.error;
  if (!error) return <Status state="loading">Loading the latest records…</Status>;
  const refused = error instanceof ApiError && (error.code === 'FORBIDDEN' || error.code === 'UNAUTHENTICATED');
  return <>
    <Status state={refused ? 'denied' : 'error'}>
      {refused ? 'Check this assignment with your campus administrator.' : 'Could not load the current records.'}
      {error instanceof ApiError && ' Reference ' + error.correlationId}
      {!refused && <Action tone="secondary" onClick={() => { void query.refetch().catch(() => {}); }}>Try again</Action>}
    </Status>
    {!refused && back}
  </>;
}

// Opaque cursors belong to a single list, event and mounted query generation.
// Keep a path back to page one even if the service rejects an expired cursor.
export function usePages(label: string) {
  const [trail, setTrail] = useState<string[]>([]);
  const cursor = trail.at(-1);
  const first = () => setTrail([]);
  function controls(next?: string) {
    const forward = next && !trail.includes(next);
    if (!forward && !cursor) return null;
    return <nav aria-label={label + ' pages'} className="partner-line">
      <small role="status">{label} · Page {trail.length + 1}</small>
      <div className="rmz-actions">
        {trail.length > 1 && <Action tone="secondary" onClick={first}>First page</Action>}
        {cursor && <Action tone="secondary" onClick={() => setTrail(trail.slice(0, -1))}>Previous page</Action>}
        {forward && <Action tone="secondary" onClick={() => setTrail([...trail, next])}>Next page</Action>}
      </div>
    </nav>;
  }
  return { cursor, controls, first };
}
