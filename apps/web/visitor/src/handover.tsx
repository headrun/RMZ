import { useContext, useLayoutEffect, useRef, useState } from 'react';
import { useQuerySession } from '@rmz/query-hooks';
import { Action, Status } from '@rmz/web-ui';
import { ServiceVisible } from './visit';

type Handover = {
  label: 'pickup code' | 'valet PIN';
  read: (signal: AbortSignal) => Promise<{ value: string; expiresAt: string } | undefined>;
};

// The table of open orders can stay mounted while browsing. No revealed value
// or reader request survives closing the service, changing tabs or opening a pass.
export function HandoverCode(props: Handover) {
  const visible = useContext(ServiceVisible);
  return visible ? <PrivateValue {...props} /> : null;
}

function PrivateValue({ label, read }: Handover) {
  const session = useQuerySession();
  const [phase, display] = useState<'hidden' | 'loading' | 'failed' | { value: string }>('hidden');
  const pending = useRef<AbortController | undefined>(undefined);

  useLayoutEffect(() => () => pending.current?.abort(), []);

  function hide() {
    pending.current?.abort();
    pending.current = undefined;
    display('hidden');
  }

  async function show() {
    if (pending.current || document.hidden || !navigator.onLine) return;
    const controller = new AbortController();
    pending.current = controller;
    const { signal } = controller;
    display('loading');
    try {
      const result = await read(signal);
      if (signal.aborted || !session.guard(() => true)()) return;
      const duration = result && Math.min(30_000, Date.parse(result.expiresAt) - Date.now());
      if (!result || !duration || duration <= 0 || document.hidden || !navigator.onLine) throw new Error();
      const timer = setTimeout(hide, duration);
      signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
      display({ value: result.value });
    } catch {
      if (!signal.aborted) {
        pending.current = undefined;
        session.guard(() => display('failed'))();
      }
    }
  }

  const revealed = typeof phase === 'object';
  return <div className="visit-flow" onKeyDown={event => { if (event.key === 'Escape') hide(); }}>
    <Action tone="secondary" busy={phase === 'loading'} aria-expanded={revealed}
      onClick={revealed ? hide : () => void show()}>{revealed ? 'Hide' : 'Show'} {label}</Action>
    {revealed && <div>
      <strong className="visit-place" aria-label={label}>{phase.value}</strong>
      <p>Share only at handover. This display closes within 30 seconds.</p>
    </div>}
    {phase === 'failed' && <Status state="denied">We couldn’t verify the {label}. Use the original browser session or ask staff to check the request.</Status>}
  </div>;
}
