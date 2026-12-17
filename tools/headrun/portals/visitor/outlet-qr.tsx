/// <reference path="./qrcode.d.ts" />
'use client';

import { create } from 'qrcode';
import { useLayoutEffect, useRef, useState } from 'react';
import { Action, Card, Field, Status, webTheme } from '../../../../packages/web-ui/src';
import type { PilotSession } from '../../client';
import { verifyOutletQR } from '../../client/qr';

type Location = { campus: string; outlet: string };

// A printable, non-personal marker. The active visit separately determines
// whether this location may be viewed, ordered from and paid for.
const marker = ({ campus, outlet }: Location) => campus + '/' + outlet;

export function OutletCode(location: Location) {
  const code = marker(location);
  const { size, data } = create(code).modules;
  let path = '';
  data.forEach((dark, i) => {
    if (dark) path += `M${i % size} ${Math.floor(i / size)}h1v1h-1z`;
  });
  return <div className="rmz-container" style={webTheme}>
    <details>
      <summary>Show guest menu QR</summary>
      <Card title="Guest menu" description="Visitors can scan this code or enter the outlet reference from their invitation.">
        <svg role="img" aria-label="Outlet QR for guest pickup" shapeRendering="crispEdges"
          viewBox={`-4 -4 ${size + 8} ${size + 8}`}
          style={{ width: 'min(100%, 17rem)', justifySelf: 'center', forcedColorAdjust: 'none' }}>
          <rect x="-4" y="-4" width={size + 8} height={size + 8} fill="var(--rmz-qr-paper)" />
          <path d={path} fill="var(--rmz-qr-ink)" />
        </svg>
        <strong>{code}</strong>
      </Card>
    </details>
  </div>;
}

export function OutletReader({ session, openFood, ...location }: Location & {
  session: PilotSession; openFood: () => void;
}) {
  const [status, setStatus] = useState<'idle' | 'checking' | 'retry'>('idle');
  const [manual, setManual] = useState(false);
  const active = useRef<AbortController | undefined>(undefined);
  const choose = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => () => active.current?.abort(), [session]);
  const busy = status === 'checking';
  async function check(input: File | string) {
    if (active.current || session.signal.aborted) return;
    const task = active.current = new AbortController();
    const signal = AbortSignal.any([session.signal, task.signal]);
    setStatus('checking');
    try {
      const expected = marker(location);
      if (typeof input === 'string') {
        if (input.trim() !== expected) throw new Error();
      } else {
        if (!['image/png', 'image/jpeg', 'image/webp'].includes(input.type) ||
            input.size > 8 * 1024 * 1024) throw new Error();
        const bitmap = await createImageBitmap(input);
        try { await verifyOutletQR(bitmap, signal, expected); }
        finally { bitmap.close(); }
      }
      signal.throwIfAborted();
      if (!await session.revalidate(signal)) throw new Error();
      signal.throwIfAborted();
      openFood();
    } catch {
      if (!signal.aborted) setStatus('retry');
    } finally {
      if (active.current === task) active.current = undefined;
    }
  }
  return <Card title="Order for pickup" description="Choose an image of the outlet QR or type the reference printed below it. Images stay on this device.">
    <input ref={choose} hidden type="file" accept="image/png,image/jpeg,image/webp"
      onChange={event => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = '';
        if (file) void check(file);
      }} />
    <div className="visit-controls">
      {typeof createImageBitmap === 'function' &&
        <Action disabled={busy} onClick={() => choose.current?.click()}>Scan outlet QR</Action>}
      <Action disabled={busy} tone="secondary" aria-expanded={manual}
        onClick={() => setManual(!manual)}>Enter outlet reference</Action>
    </div>
    {manual && <form className="visit-flow" onSubmit={event => {
      event.preventDefault();
      void check(String(new FormData(event.currentTarget).get('outlet') ?? ''));
    }}>
      <Field label="Outlet reference" name="outlet" autoComplete="off" maxLength={257} required />
      <Action type="submit" disabled={busy}>Open outlet menu</Action>
    </form>}
    {busy && <Status state="loading">Checking your visit…</Status>}
    {status === 'retry' && <Status state="error">This outlet could not be verified for your visit. Check the reference or refresh your visit.</Status>}
  </Card>;
}
