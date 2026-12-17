import { useState } from 'react';
import { Action } from '@rmz/web-ui';

// Only cursor history lives here. The shared hooks own records and query keys.
export function usePages(owner = '') {
  const [state, move] = useState({ owner, stack: [] as string[] });
  const stack = state.owner === owner ? state.stack : [];
  const cursor = stack.at(-1);
  return {
    input: cursor ? { cursor } : {},
    controls(label: string, next?: string | null) {
      if (!cursor && !next) return null;
      return <nav aria-label={label + ' pages'} className="rmz-actions">
        <Action tone="secondary" disabled={!cursor} aria-label={'Previous ' + label}
          onClick={() => move({ owner, stack: stack.slice(0, -1) })}>Previous</Action>
        <span aria-live="polite">Page {stack.length + 1}</span>
        <Action tone="secondary" disabled={!next || stack.includes(next)} aria-label={'Next ' + label}
          onClick={() => next && move({ owner, stack: [...stack, next] })}>Next</Action>
      </nav>;
    },
  };
}
